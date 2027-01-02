import { deliveryTutorials, TutorialError } from './delivery-tutorials.mjs';
import {
  archivedAttachmentKey,
  closeRecordAttachmentReader,
  exportCloseReplayAttachments,
  retainProofAttachments,
} from './close-delivery-record.mjs';
import {
  deliveryProofRevisions,
  proofJson,
  readProofAttachment,
  receiptBrowserReplays,
} from './delivery-proof-revisions.mjs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { writeDiscussionEvidence } from './discussion-evidence.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { createDiscussionRuntime } from './discussion-codex.mjs';
import { parseRetroResult, retroSchema } from './issue-chat.mjs';
import { boundConversationThreads, conversationState } from './conversation-store.mjs';
import { conversationTimeline } from './conversation-view.mjs';
import { readQueue } from './data.mjs';
import { redactValue } from './activity.mjs';
import { digest, git, requireThat } from './common.mjs';
import { exportRetroThread, groupVerificationTurns, repairTurns } from './flow-retro-thread.mjs';
import {
  deliveryReplayCandidate,
  finalDeliveryReplay,
  receiptBrowserReplay,
  repairRoundReplay,
  receiptDeliveredBrowserReplay,
  receiptRepairBrowserProof,
  repairRoundBrowserFixture,
} from './flow-repair-evidence.mjs';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { groupClosureProof } from './flow-group-closure.mjs';
import { retainedGroupAttempt } from './flow-group-proof.mjs';
import { mergeStoreFailures } from './merge-store-failures.mjs';
import { confirmedMergeOutcome, withMergeOutcome } from './flow-merge-timing.mjs';
import {
  closeDeliveryReference,
  readRetroEvidence,
  retroBatchContributions,
  retroRepairIndex,
  withRepairDiffs,
} from './flow-retro-delivery.mjs';

function closureSnapshot(root, issue, flow) {
  return flow.closing?.groupProof ?? groupClosureProof(root, issue, flow, flow.workspace?.checkout);
}

async function readThread(connection, id, signal, attempts) {
  try {
    const result = await Promise.race([
      connection.ready().then(() => connection.call('thread/read', { threadId: id, includeTurns: true })),
      delay(8000, null, { signal, ref: false }),
    ]);
    const thread = result?.thread;
    signal.throwIfAborted();
    return exportRetroThread(id, thread, attempts);
  } catch (error) {
    return exportRetroThread(id, null, attempts, redactValue(error.message));
  }
}

async function retroHistory(service, { issue, flow, signal }) {
  const queue = readQueue(service.root, { location: issue.location, issueId: issue.id });
  const report = queue.issues.find((entry) => entry.id === issue.id) ?? issue;
  const timeline = conversationTimeline(service, queue, report);
  const saved = conversationState(service.root, issue.id);
  const attempts = [...flow.blocks, ...(flow.retiredBlocks || [])]
    .filter((block) => block.kind !== 'retro')
    .flatMap((block) => block.attempts.map((attempt) => ({ block: block.label, kind: block.kind, ...attempt })))
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  const closeDelivery = closeDeliveryReference(service.root, report, flow, attempts);
  const histories = await retroBatchContributions(service, issue.id, flow, closeDelivery);
  const contributions = histories
    .flatMap((entry) => [linkedMergeAttempt(entry), linkedMergeAttempt(entry.enclosing)])
    .filter(Boolean);
  const mergeAttempts = await Promise.all(
    uniqueAttempts([...attempts.filter(isMergeEvidenceAttempt), ...contributions]).map(async (attempt) => ({
      ...attempt,
      storeFailures: await retroStoreFailures(service, attempt.id),
      confirmedOutcome: await confirmedMergeOutcome(
        service.projectStores,
        attempt.contribution?.issueId ?? issue.id,
        attempt
      ),
    }))
  );
  const linkedRepairs = histories.flatMap(({ history }) => [...history.repairs, ...(history.batch?.repairs ?? [])]);
  const looseRepairs = attempts
    .filter(isMergeEvidenceAttempt)
    .flatMap((attempt) => optionalReference(retroRepairIndex(service.root, attempt)));
  const mergeRepairs = [
    ...new Map([...looseRepairs, ...linkedRepairs].map((entry) => [entry.attemptId, entry])).values(),
  ];
  const threadAttempts = withIndexedRepairTurns(attempts, mergeAttempts, mergeRepairs);
  const threadIds = new Set(
    [
      ...boundConversationThreads(saved),
      ...timeline.map((event) => event.source?.threadId),
      ...attempts.map((entry) => entry.result?.threadId),
      ...threadAttempts.flatMap((entry) => repairTurns(entry).map(({ threadId }) => threadId)),
      ...attempts.flatMap((entry) => groupVerificationTurns(entry).map(({ threadId }) => threadId)),
    ].filter(Boolean)
  );
  const threads = await Promise.all([...threadIds].map((id) => readThread(service.codex, id, signal, threadAttempts)));
  signal.throwIfAborted();
  return {
    issueId: issue.id,
    report: issue.content,
    timeline,
    attempts,
    mergeAttempts,
    mergeRepairs,
    histories,
    closeDelivery,
    threads: threads.toSorted((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity)),
    groupClosure: closureSnapshot(service.root, issue, flow),
    childProof: attempts.find(({ kind, closureId }) => kind === 'close' && closureId === flow.closing?.id)?.result
      ?.childProof,
    coverage:
      'The report and histories available to this runner are included. Other runners may have local records this runner cannot see.',
  };
}

function linkedMergeAttempt(entry) {
  if (!entry?.attempt) return;
  const { attempt, contribution, history, result } = entry;
  return {
    ...attempt,
    kind: 'merge',
    contribution,
    result: { ...result, deliveryReceipt: history.unavailable ? undefined : history.deliveryReceipt },
  };
}

function uniqueAttempts(attempts) {
  return [...new Map(attempts.map((entry) => [entry.id, entry])).values()];
}

function isMergeEvidenceAttempt({ kind, evidence = [] }) {
  return kind === 'merge' || evidence.some(({ label }) => label === 'Merge repair index');
}

function withIndexedRepairTurns(attempts, mergeAttempts, indexes) {
  const turns = new Map(indexes.map(({ attemptId, attempts = [] }) => [attemptId, attempts]));
  const sources = new Map([...attempts, ...mergeAttempts].map((attempt) => [attempt.id, attempt]));
  for (const id of turns.keys()) if (!sources.has(id)) sources.set(id, { id });
  return [...sources.values()].map((attempt) => {
    const recorded = repairTurns(attempt);
    const recovered = (turns.get(attempt.id) ?? []).flatMap(({ round, conversation }) => {
      const id = `${attempt.id}-repair-${round}`;
      if (!conversation?.turnId || recorded.some((turn) => turn.id === id)) return [];
      return [{ repairTurn: { id, ...conversation } }];
    });
    return { ...attempt, evidence: [...(attempt.evidence ?? []), ...recovered] };
  });
}

function retroEvidence(
  root,
  { issueId, mergeAttempts, mergeRepairs, histories, closeDelivery, childProof, ...history }
) {
  const directory = join(root, '.issues/factory-ui/flow-evidence', 'retro-' + randomUUID());
  const fixtures = deliveryRepairFixtures(root, mergeAttempts, mergeRepairs);
  const delivery = exportCloseDelivery(root, directory, closeDelivery, history.groupClosure, fixtures, issueId);
  const safe = redactValue({
    ...history,
    groupClosure: retroGroupClosure(history.groupClosure, delivery, childProof),
    repairs: exportRepairEvidence(root, directory, repairEvidenceSources(issueId, history.attempts, histories)),
    mergeRepairs: mergeRepairs.map((entry, index) =>
      exportMergeRepair(
        root,
        directory,
        withRepairDiffs(root, directory, entry),
        index + 1,
        history.threads,
        mergeAttempts
      )
    ),
    mergeTimings: exportMergeTimings(root, directory, mergeAttempts),
    deliveryReceipts: exportDeliveryReceipts(root, directory, mergeAttempts, fixtures),
    batchContributions: histories.map(({ contribution, history }) => ({
      ...contribution,
      ...history,
      repairs: repairLinks(history.repairs),
      batch: history.batch && { ...history.batch, repairs: repairLinks(history.batch.repairs) },
    })),
    closeDelivery: delivery,
    groupVerifications: exportGroupVerifications(root, directory, history),
  });
  const sections = Object.fromEntries(
    [
      'report',
      'timeline',
      'attempts',
      'threads',
      'repairs',
      'mergeRepairs',
      'mergeTimings',
      'deliveryReceipts',
      'batchContributions',
      'closeDelivery',
      'groupVerifications',
      'groupClosure',
    ].map((key) => [key, writeDiscussionEvidence(directory, key + '.json', JSON.stringify(safe[key], null, 2))])
  );
  const attempts = sections.attempts;
  const attachments = retainProofAttachments(
    root,
    undefined,
    directory,
    'attempts-attachments.json',
    {
      attempts: safe.attempts,
    },
    { parent: attempts.path }
  );
  if (attachments) attempts.attachmentIndex = attachments;
  const index = { sections, coverage: safe.coverage };
  return { index, reference: writeDiscussionEvidence(directory, 'index.json', JSON.stringify(index, null, 2)) };
}

function retroGroupClosure(group, { proofRevisions }, childProof) {
  if (!group) return group;
  return { ...group, ...(proofRevisions && { proofRevisions }), ...(childProof && { children: childProof }) };
}

function repairLinks(repairs = []) {
  return repairs.map(({ attemptId, file, attempts, unavailable }) => ({
    attemptId,
    file,
    rounds: attempts?.map(({ round, conversation }) => ({ round, conversation })),
    unavailable,
  }));
}

function repairEvidenceSources(issueId, attempts, histories) {
  const contributions = histories.flatMap(({ attempt, enclosing, contribution }) => [
    { attempt, issueIds: [contribution.issueId] },
    { attempt: enclosing?.attempt, issueIds: [contribution.batchIssueId, contribution.issueId] },
  ]);
  return [...attempts.map((attempt) => ({ attempt, issueIds: [issueId] })), ...contributions];
}

function exportRepairEvidence(root, directory, sources) {
  const files = sources.flatMap(({ attempt, issueIds }) =>
    (attempt?.evidence ?? [])
      .filter(({ repairTurn }) => repairTurn)
      .map((file) => ({ attemptId: attempt.id, file, issueIds }))
  );
  const turns = Map.groupBy(files, ({ attemptId, file: { repairTurn } }) =>
    JSON.stringify([attemptId, repairTurn.threadId, repairTurn.turnId ?? repairTurn.id])
  );
  return [...turns.values()].map((entries, index) => exportRepair(root, directory, entries, index + 1));
}

async function retroStoreFailures(service, attemptId) {
  try {
    const report = await mergeStoreFailures(service.root, service.projectStores?.coordination, attemptId);
    if (report.failures.length) return report;
    return { unavailable: 'No retained PostgreSQL failure records match this Merge attempt.' };
  } catch {
    return { unavailable: 'Could not read the PostgreSQL failure records for this Merge attempt.' };
  }
}

function exportMergeTimings(root, directory, attempts) {
  return attempts.map((attempt, index) => ({
    attemptId: attempt.id,
    contribution: attempt.contribution,
    timing: exportMergeTiming(root, directory, attempt, `merge-timing-${index + 1}.json`),
    storeFailures: attempt.storeFailures.unavailable
      ? attempt.storeFailures
      : writeDiscussionEvidence(
          directory,
          `merge-store-failures-${index + 1}.json`,
          JSON.stringify(redactValue(attempt.storeFailures), null, 2)
        ),
  }));
}

function exportMergeTiming(root, directory, attempt, name) {
  const { evidence = [] } = attempt;
  const file = evidence.find(({ key }) => key === 'mergeTiming');
  if (!file) return { unavailable: 'This Merge attempt has no retained timing evidence.' };
  return exportMergeOutcome(root, directory, file, name, attempt);
}

function exportMergeOutcome(root, directory, file, name, { id, endedAt, mergeTimingTail, confirmedOutcome }) {
  try {
    const report = JSON.parse(readRetroEvidence(root, file));
    requireThat(report.attemptId === id, 'The retained timing does not match the saved Merge attempt.');
    const timing = [endedAt, mergeTimingTail].some(Boolean)
      ? withMergeOutcome({ ...report, endedAt: endedAt ?? report.endedAt }, mergeTimingTail, confirmedOutcome)
      : report;
    const compact = compactBossPolls(timing);
    return {
      ...writeDiscussionEvidence(directory, name, JSON.stringify(compact, null, 2)),
      sourceSha256: file.sha256,
      label: file.label,
    };
  } catch (error) {
    return { sha256: file.sha256, unavailable: error.message };
  }
}

function compactBossPolls(timing) {
  const polls = timing.intervals.filter(isQueuedBossPoll);
  if (polls.length < 2) return timing;
  return {
    ...timing,
    bossSlotPolling: {
      queuedRequests: polls.length,
      firstObservedAt: polls[0].startedAt,
      lastObservedAt: polls.at(-1).finishedAt,
    },
    intervals: compactBossPollIntervals(timing.intervals),
  };
}

function isQueuedBossPoll({ phase, status }) {
  return phase === 'boss-slot-request' && status === 'queued';
}

const isCompactableBossPoll = (event) => isQueuedBossPoll(event) && !event.unknown;

function compactBossPollIntervals(events) {
  const intervals = [];
  let run;
  for (const event of events) {
    if (isCompactableBossPoll(event)) {
      run = recordBossPoll(intervals, run, event);
    } else {
      intervals.push(event);
      if (event.phase !== 'unattributed') run = undefined;
    }
  }
  return intervals;
}

function recordBossPoll(intervals, run, event) {
  const { id, startedAt, finishedAt, elapsedMs, ...state } = event;
  if (run && isDeepStrictEqual(run.state, state)) {
    run.polling.queuedRequests += 1;
    run.polling.lastObservedAt = finishedAt;
    return run;
  }
  const polling = { queuedRequests: 1, firstObservedAt: startedAt, lastObservedAt: finishedAt };
  intervals.push({ ...event, polling });
  return { state, polling };
}

function deliveryRepairFixtures(root, attempts, repairs) {
  const fixtures = new Map();
  for (const { attemptId, attempts: rounds = [] } of repairs) {
    const receipt = mergeAttemptReceipt(attempts, attemptId);
    if (!receipt?.sha256) continue;
    fixtures.set(
      receipt.sha256,
      rounds.flatMap((round) => optionalReference(repairRoundBrowserFixture(root, attemptId, round)))
    );
  }
  return fixtures;
}

function exportDeliveryReceipts(root, directory, attempts, fixtures) {
  return attempts
    .filter(({ result }) => result?.revision)
    .map(({ id, result, contribution }, index) => ({
      ...exportDeliveryReceipt(root, directory, id, result.deliveryReceipt, index + 1, fixtures),
      contribution,
      reportedRevision: result.revision,
    }));
}

function exportDeliveryReceipt(root, directory, attemptId, file, position, fixtures) {
  const prefix = 'delivery-' + position;
  if (!file) return { attemptId, receipt: { unavailable: 'No delivery receipt was linked.' } };
  try {
    const bytes = readRetroEvidence(root, file);
    const data = JSON.parse(bytes);
    const { candidate, delivered, comparisonTarget, jobs } = data;
    const repairBrowserFixtures = fixtures.get(file.sha256);
    const receipt = writeDiscussionEvidence(directory, prefix + '-receipt.json', bytes);
    return {
      attemptId,
      receipt,
      candidate,
      delivered,
      comparisonTarget,
      jobs: recordedDeliveryJobs(jobs),
      proofRevisions: exportProofRevisions(
        directory,
        prefix,
        (file) => readProofAttachment(root, file),
        { ...data, repairBrowserFixtures },
        data
      ),
      ...exportReceiptBrowser(root, directory, file, candidate, delivered, prefix),
    };
  } catch (error) {
    return { attemptId, receipt: { sha256: file.sha256, unavailable: error.message } };
  }
}

function recordedDeliveryJobs(jobs) {
  return jobs?.length ? jobs : { unavailable: 'No CI jobs were retained.' };
}

function exportReceiptBrowser(root, directory, file, candidate, delivered, prefix) {
  const proof = receiptRepairBrowserProof(root, file, deliveryReplayCandidate(candidate, delivered));
  const replay = receiptDeliveredBrowserReplay(root, file, candidate, delivered);
  return {
    repairBrowserProof: exportRepairProof(proof, (attachment) =>
      exportRepairAttachment(root, directory, attachment, prefix + '-repair-browser.json')
    ),
    finalBrowser: exportOptionalReplay(root, directory, replay, prefix) ?? {
      unavailable: 'No retained matching browser replay.',
    },
  };
}

function exportOptionalReplay(root, directory, replay, prefix) {
  if (replay) return exportBrowserReplay(root, directory, replay, prefix);
}

function exportMergeRepair(
  root,
  directory,
  { attemptId, attempts, delivery, contribution, file, unavailable, receipt: linkedReceipt },
  position,
  threads,
  mergeAttempts
) {
  if (unavailable) return { attemptId, contribution, sha256: file?.sha256, unavailable };
  const receipt = [linkedReceipt, mergeAttemptReceipt(mergeAttempts, attemptId)].find(Boolean);
  const prefix = `merge-repair-${position}`;
  const saved = new Map();
  const copy = (source, parentPath = file.path) => {
    if (!saved.has(source.sha256)) {
      const name = `${prefix}-attachment-${saved.size + 1}-${basename(source.path)}`;
      saved.set(source.sha256, exportRepairAttachment(root, directory, source, name, parentPath));
    }
    return saved.get(source.sha256);
  };
  return {
    attemptId,
    contribution,
    index: copy(file),
    delivery: delivery ?? { unavailable: 'The repair index has no recorded delivery.' },
    attempts: attempts.map((entry) => {
      const round = exportRepairAttempt(root, entry, copy, file.path, threads);
      const replay = exportRoundReplay(root, directory, receipt, entry, attemptId, prefix);
      const fixture = repairRoundBrowserFixture(root, attemptId, entry);
      return {
        id: `${attemptId}-repair-${entry.round}`,
        ...round,
        replay,
        browserFixture: exportRepairProof(fixture, copy),
        browserUnavailable: roundBrowserGap(round.browserProof, replay),
      };
    }),
  };
}

function mergeAttemptReceipt(attempts, attemptId) {
  return attempts.find(({ id }) => id === attemptId)?.result?.deliveryReceipt;
}

function exportRoundReplay(root, directory, receipt, entry, attemptId, prefix) {
  const { repairedRevision, round, passingBrowser } = entry;
  if (!repairedRevision) return;
  const { commit: head, tree } = repairedRevision;
  const replay =
    passingBrowser ??
    repairRoundReplay(root, entry, attemptId) ??
    roundReceiptReplay(root, receipt, { head, tree }, { attemptId, round });
  return exportOptionalReplay(root, directory, replay, `${prefix}-round-${round}-browser`);
}

function roundReceiptReplay(root, receipt, candidate, { attemptId, round }) {
  const replay = receiptBrowserReplay(root, receipt, candidate);
  if (!replay || !replayMatchesRound(replay, candidate.head, { attemptId, round })) return;
  return { ...replay, repairOrigin: { ...replay.repairOrigin, attemptId, round } };
}

function replayMatchesRound({ candidate: { head, commit = head }, repairOrigin = {} }, revision, { attemptId, round }) {
  const origin = { attemptId, round, ...repairOrigin };
  return [commit === revision, origin.attemptId === attemptId, origin.round === round].every(Boolean);
}

function roundBrowserGap(proof, replay) {
  if (!proof && !replay) return 'No matching repair browser replay was retained.';
}

function repairOutcome(root, result, parentPath) {
  if (!result) return {};
  try {
    return JSON.parse(readRetroEvidence(root, result, parentPath));
  } catch {
    return {};
  }
}

function observationLog(refs, path) {
  if (typeof path !== 'string') return;
  const name = basename(path);
  return refs.find(({ path }) => basename(path) === name || basename(path).endsWith('-' + name));
}

function repairBrowserObservations(root, refs, copy, parentPath, items) {
  const artifact = refs.find(({ label }) => label === 'Recorded operation result');
  const { browserRuns = [], locallyObservedFailures = [] } = repairOutcome(root, artifact, parentPath);
  const observations = [
    ...locallyObservedFailures.map((failure) => ({ status: 'failed', ...failure })),
    ...browserRuns.map(classifyBrowserObservation),
  ];
  return observations
    .flatMap((observation) => exportBrowserObservations(observation, refs, copy, parentPath, items))
    .sort((a, b) => observationSequence(a) - observationSequence(b));
}

function observationSequence({ logs }) {
  return Math.min(...logs.map(({ execution }) => execution?.sequence ?? Infinity));
}

function exportBrowserObservations({ log, logs = [], ...record }, refs, copy, parentPath, items) {
  const paths = [log, ...logs].filter(Boolean);
  if (!paths.length) return [{ ...record, logs: [] }];
  return paths.map((path) => ({
    ...record,
    logs: [
      {
        ...copyObservationLog(refs, path, copy, parentPath),
        execution: observationExecution(items, path),
      },
    ],
  }));
}

function observationExecution(items, path) {
  const log = basename(path);
  const writes = items.filter(
    ({ command = '' }) => command.includes('node scripts/flow-browser.mjs') && command.includes(log)
  );
  const item = writes.at(-1);
  if (!item) return;
  const { command, exitCode, sequence, status, timestamp } = item;
  return { command, exitCode, sequence, status, timestamp, overwrittenRuns: writes.length - 1 };
}

function classifyBrowserObservation(run) {
  return {
    ...run,
    status: run.exitCode === 0 ? 'passed' : 'failed',
    ...(run.browserReportedGitIdentity?.clean === false && {
      qualification: 'The browser ran while its parent checkout had uncommitted changes.',
    }),
  };
}

function copyObservationLog(refs, path, copy, parentPath) {
  const reference = observationLog(refs, path);
  return reference
    ? copy(reference, parentPath)
    : { unavailable: 'No retained hash-verified log named ' + basename(path) };
}

function exportRepairAttempt(
  root,
  { result, log, failure, browserProof, replays, passingBrowser, ...attempt },
  copy,
  parentPath,
  threads
) {
  const outcome = repairOutcome(root, result, parentPath);
  const attachments = outcome.evidence ?? [];
  const { items = [] } = findProofTurn(threads, attempt.conversation ?? {}) ?? {};
  return {
    ...attempt,
    status: outcome.status,
    result: copyReference(result, copy),
    attachments: attachments.map((reference) => copy(reference, result.path)),
    browserObservations: repairBrowserObservations(root, attachments, copy, parentPath, items),
    browserProof: exportRepairProof(browserProof, copy),
    replays: replays?.map(({ log, results, files, ...replay }) => ({
      ...replay,
      log: copyReference(log, copy),
      results: copyReference(results, copy),
      files: files?.map((file) => copy(file)),
    })),
    log: copyReference(log, copy),
    failure: exportRepairFailure(failure, copy),
  };
}

function copyReference(reference, copy) {
  if (reference) return copy(reference);
}

function exportRepairProof(proof, copy) {
  if (proof) return { ...proof, file: copy(proof.file) };
}

function exportRepairFailure(failure, copy) {
  return {
    ...failure,
    ciUnavailable:
      failure.ciRuns?.length || failure.ciFailure ? undefined : 'No CI observation was retained for this failure.',
    evidence: failure.evidence?.map((reference) => copy(reference)),
    checks: failure.checks?.map((check) => ({ ...check, log: check.log && copy(check.log) })),
  };
}

function exportRepairAttachment(root, directory, file, name, parentPath) {
  try {
    const bytes = readRetroEvidence(root, file, parentPath);
    return { ...writeDiscussionEvidence(directory, name, bytes), label: file.label };
  } catch (error) {
    const { status } = readProofAttachment(root, file);
    return { path: file.path, sha256: file.sha256, status, unavailable: error.message };
  }
}

function exportCloseDelivery(root, directory, file, groupProof, fixtures, issueId) {
  if (!file) return { unavailable: 'No Close delivery manifest was retained.' };
  try {
    return exportSavedCloseDelivery(root, directory, file, groupProof, fixtures, issueId);
  } catch (error) {
    if (error instanceof TutorialError) throw error;
    return { sha256: file.sha256, unavailable: error.message };
  }
}

function exportSavedCloseDelivery(root, directory, file, groupProof, fixtures, issueId) {
  const bytes = readRetroEvidence(root, file);
  const record = JSON.parse(bytes);
  const read = retroCloseReader(root, file, record);
  const archive = (record.attachments ?? []).map((entry) => exportCloseAttachment(directory, entry, read));
  const refreshed = refreshCloseExport(root, directory, record, groupProof, archive) ?? { record, bytes, read };
  const manifest = writeDiscussionEvidence(directory, 'close-delivery.json', refreshed.bytes);
  const { tutorialRequirements } = deliveryTutorials(
    root,
    { id: issueId, title: issueId },
    refreshed.record,
    refreshed.read
  );
  return {
    manifest,
    archive,
    tutorialRequirements,
    ...closeDeliveryDetails(root, directory, refreshed.record, refreshed.read, fixtures),
  };
}

function refreshCloseExport(root, directory, record, groupProof, archive) {
  const updated = exportCloseReplayAttachments(root, directory, record, groupProof);
  if (!updated) return;
  const read = closeRecordAttachmentReader(directory, updated, root);
  const copied = new Set(archive.map(archivedAttachmentKey));
  archive.push(
    ...updated.attachments
      .filter((entry) => !copied.has(archivedAttachmentKey(entry)))
      .map((entry) => exportCloseAttachment(directory, entry, read))
  );
  return { record: updated, bytes: JSON.stringify(updated, null, 2) + '\n', read };
}

function exportCloseAttachment(directory, entry, read) {
  const { bytes, status } = read(entry);
  if (!bytes) return { ...entry, unavailable: status };
  return { ...entry, exported: writeDiscussionEvidence(directory, basename(entry.path), bytes) };
}

function closeDeliveryDetails(root, directory, record, read, fixtures) {
  const { batchDelivery = {}, observedCheckoutRevision, verificationRerun } = record;
  const candidate = record.testedIssueCandidate ?? { commit: record.head, tree: record.candidateTree };
  const receipt = exportDeliveryReceipt(root, directory, undefined, record.deliveryReceipt, 'close', fixtures);
  const rawReceipt = proofJson(read, record.deliveryReceipt).data ?? {};
  const proofRevisions = exportProofRevisions(
    directory,
    'close',
    read,
    withCloseRepairFixtures(record, fixtures),
    rawReceipt
  );
  return {
    testedIssueCandidate: candidate,
    deliveredMergeRevision: batchDelivery.revision ?? record.deliveredMergeRevision,
    observedCheckoutRevision,
    verificationRerun,
    closure: record.closure,
    bossDeliveryHistory: record.bossDeliveryHistory,
    receipt: closeReceiptCopy(directory, read, record.deliveryReceipt),
    attachmentGaps: record.gaps,
    proofRevisions,
    issueCI: exportCloseCI(record, candidate, receipt),
    batchCI: closeBatchCI(record),
    ...closeBrowserEvidence(root, directory, record, receipt, proofRevisions),
  };
}

function withCloseRepairFixtures(record, fixtures) {
  const { deliveryReceipt, repairBrowserFixtures = fixtures.get(deliveryReceipt?.sha256) } = record;
  return { ...record, repairBrowserFixtures };
}

function closeReceiptCopy(directory, read, file) {
  if (!file) return { unavailable: 'No Close delivery receipt was linked.' };
  const { bytes, status } = read(file);
  if (bytes) return writeDiscussionEvidence(directory, 'close-candidate-receipt.json', bytes);
  return { ...file, unavailable: status };
}

function retroCloseReader(root, file, record) {
  if (record.attachments) return closeRecordAttachmentReader(dirname(file.path), record, root);
  return (ref) => readProofAttachment(root, ref);
}

function exportProofRevisions(directory, prefix, read, record, receipt) {
  const proof = deliveryProofRevisions(read, record, receipt);
  const copies = new Map();
  function retain(file) {
    if (!copies.has(file.sha256)) {
      const { bytes, status } = read(file);
      const name = `${prefix}-proof-${copies.size + 1}-${basename(file.path)}`;
      const copy = bytes ? writeDiscussionEvidence(directory, name, bytes) : { unavailable: status };
      copies.set(file.sha256, { ...file, exported: copy });
    }
    return copies.get(file.sha256);
  }
  return { ...proof, items: proof.items.map((row) => ({ ...row, evidence: row.evidence.map(retain) })) };
}

function closeBatchCI({ batchCI, batchDelivery, checks }) {
  if (!batchDelivery) return;
  return batchCI ?? { pr: batchDelivery.pr, candidate: batchDelivery.tested, checks };
}

function closeBrowserEvidence(root, directory, record, receipt, proof) {
  const browser = matchingCloseReplay(record.browser, proof);
  const repairBrowserProof = exportRepairProof(record.repairBrowserProof, (proof) =>
    exportRepairAttachment(root, directory, proof, 'close-repair-browser.json')
  );
  return {
    browser: browser ?? receipt.finalBrowser ?? { unavailable: 'No focused issue browser replay was retained.' },
    repairBrowserProof: repairBrowserProof ?? receipt.repairBrowserProof,
  };
}

function closeReplayExport(replay, proof) {
  const digest = replay?.results?.sha256;
  const row = proof.items.find(({ id, finalCandidate }) => finalCandidate && id === digest);
  if (!row) return;
  const saved = new Map(row.evidence.map(({ sha256, exported }) => [sha256, exported]));
  const { log, results, files = [], ...browser } = replay;
  return {
    ...browser,
    log: saved.get(log.sha256),
    results: saved.get(results.sha256),
    files: files.map(({ sha256 }) => saved.get(sha256)),
  };
}

function matchingCloseReplay(replay, proof) {
  return closeReplayExport(replay, proof) ?? archivedCloseReplay(proof);
}

function archivedCloseReplay({ items }) {
  const final = items.filter(({ finalCandidate }) => finalCandidate);
  const row = final.find(({ scope }) => scope === 'boss-batch') ?? final.find(({ scope }) => scope === 'issue');
  if (!row) return;
  const {
    source: { commit: head, tree },
    evidence,
    ...replay
  } = row;
  const [results, log, ...files] = evidence.map(({ exported }) => exported);
  return { ...replay, candidate: { head, tree }, results, log, files };
}

function exportCloseCI(record, candidate, receipt) {
  const ci = record.issueCI ?? { pr: record.number, candidate };
  if (sameReceiptCandidate(receipt.candidate, candidate))
    return { ...ci, jobs: ci.jobs ?? receipt.jobs, evidence: receipt.receipt };
  return { ...ci, ...unlinkedCloseCI(record, ci) };
}

function sameReceiptCandidate(saved, candidate) {
  return saved && saved.commit === candidate.commit && saved.tree === candidate.tree;
}

function unlinkedCloseCI(record, ci) {
  if (!record.batchDelivery) return { checks: ci.checks ?? record.checks };
  return { unavailable: ci.unavailable ?? 'No matching issue CI receipt was retained.' };
}

function workGroupProof({ artifacts }) {
  return artifacts?.files?.subIssueProof;
}

function exportGroupVerifications(root, directory, { attempts, threads }) {
  const operations = attempts
    .filter(({ kind }) => ['merge', 'close'].includes(kind))
    .map(({ id, kind, status, result }) => ({
      id,
      kind,
      status,
      head: result?.head,
      revision: result?.revision,
      candidate: result?.groupProof?.candidate,
    }));
  return attempts.flatMap((attempt, index) =>
    exportAttemptVerifications(root, directory, attempt, 'group-verification-' + (index + 1), threads, operations)
  );
}

function exportAttemptVerifications(root, directory, attempt, prefix, threads, operations) {
  const files = (attempt.evidence ?? []).filter(({ groupVerification }) => groupVerification);
  const indexed = files.map((file, position) =>
    exportIndexedVerification(root, directory, attempt.id, file, prefix + '-' + (position + 1), operations)
  );
  const work = workGroupProof(attempt)
    ? [exportWorkVerification(root, directory, attempt, prefix, threads, operations)]
    : [];
  const legacy = files.length ? [] : exportLegacyVerifications(root, directory, attempt, prefix, threads, operations);
  return [...indexed, ...work, ...exportDeliveryReplays(root, directory, attempt, prefix, operations), ...legacy];
}

function exportBrowserReplay(root, directory, { log, results, files, ...browser }, prefix) {
  return {
    ...browser,
    log: log && exportRepairAttachment(root, directory, log, prefix + '.log'),
    results: results && exportRepairAttachment(root, directory, results, prefix + '.json'),
    files: files?.map((file, index) =>
      exportRepairAttachment(root, directory, file, `${prefix}-${index + 1}-${basename(file.path)}`)
    ),
  };
}

function exportDeliveryReplays(root, directory, attempt, prefix, operations) {
  const deliveryReceipt = attempt.result?.deliveryReceipt;
  if (!deliveryReceipt) return [];
  try {
    const receipt = JSON.parse(readRetroEvidence(root, deliveryReceipt));
    const { candidate, delivered, comparisonTarget, jobs } = receipt;
    return receiptBrowserReplays(receipt).map((replay, index) => {
      const finalCandidate = finalDeliveryReplay(root, receipt, delivered ?? candidate, replay);
      return {
        attemptId: attempt.id,
        operations,
        ...exportBrowserReplay(root, directory, replay, `${prefix}-browser-${index + 1}`),
        finalCandidate,
        ...(!finalCandidate && { unavailable: 'No verified browser replay covers the delivered tree.' }),
        delivered: { candidate, revision: delivered, comparisonTarget, jobs },
      };
    });
  } catch (error) {
    return [{ attemptId: attempt.id, operations, unavailable: error.message }];
  }
}

function optionalReference(file) {
  return file ? [file] : [];
}

function legacyProofHead(path) {
  return /^group-proof-([0-9a-f]{40,64})$/.exec(basename(dirname(path)))?.[1];
}

function legacyResponseMatches(item, sha256) {
  return item.type === 'agentMessage' && typeof item.text === 'string' && digest(item.text) === sha256;
}

function legacyTurn(threads, response) {
  if (!response?.sha256) return {};
  const matches = threads.flatMap(({ id, turns = [] }) =>
    turns
      .filter(({ items }) => items.some((item) => legacyResponseMatches(item, response.sha256)))
      .map((turn) => ({ threadId: id, turnId: turn.id }))
  );
  return matches.length === 1 ? matches[0] : {};
}

function legacyTree(root, head) {
  try {
    return git(root, 'rev-parse', '--verify', head + '^{tree}');
  } catch {
    return undefined;
  }
}

function exportLegacyVerifications(root, directory, attempt, prefix, threads, operations) {
  const evidence = attempt.evidence ?? [];
  const files = evidence.filter(
    ({ path = '' }) => basename(path).startsWith('artifact-subIssueProof-') && legacyProofHead(path)
  );
  return files.map((file, index) => {
    const matching = evidence.filter(({ path = '' }) => dirname(path) === dirname(file.path));
    return exportLegacyVerification(root, directory, file, matching, prefix + '-legacy-' + (index + 1), threads, {
      attemptId: attempt.id,
      operations,
    });
  });
}

function exportLegacyVerification(root, directory, file, matching, prefix, threads, linked) {
  const head = legacyProofHead(file.path);
  const response = matching.find(({ path }) => basename(path) === 'output.txt');
  const logs = matching.filter(({ path }) => basename(path).startsWith('artifact-log-'));
  return {
    ...linked,
    ...legacyTurn(threads, response),
    head,
    tree: legacyTree(root, head),
    proof: exportRepairAttachment(root, directory, file, prefix + '-proof.json'),
    logs: logs.map((log, index) => exportRepairAttachment(root, directory, log, `${prefix}-command-${index + 1}.log`)),
  };
}

function exportIndexedVerification(root, directory, attemptId, file, prefix, operations) {
  const linked = { attemptId, ...file.groupVerification, operations };
  try {
    const { proof, logs } = JSON.parse(readRetroEvidence(root, file));
    return {
      ...linked,
      proof: proof && exportRepairAttachment(root, directory, proof, prefix + '-proof.json'),
      logs: logs.map((log, position) => ({
        command: log.command,
        ...exportRepairAttachment(root, directory, log, `${prefix}-command-${position + 1}.log`),
      })),
    };
  } catch (error) {
    return { ...linked, unavailable: error.message };
  }
}

function findProofTurn(threads, { threadId, turnId }) {
  const thread = threads.find(({ id }) => id === threadId);
  return thread?.turns?.find(({ id }) => id === turnId);
}

function exportTurnLogs(directory, prefix, items = []) {
  return items
    .filter(({ type, command }) => type === 'commandExecution' && command)
    .map(({ command, aggregatedOutput, exitCode, status }, index) => ({
      command,
      status,
      exitCode,
      ...(typeof aggregatedOutput === 'string'
        ? writeDiscussionEvidence(directory, `${prefix}-command-${index + 1}.log`, redactValue(aggregatedOutput))
        : { unavailable: 'The provider did not return command output.' }),
    }));
}

function workVerificationLogs(root, directory, attempt, turn, prefix) {
  const logs = exportTurnLogs(directory, prefix, turn.items);
  const savedLog = attempt.artifacts?.files?.log;
  if (savedLog) logs.push(exportRepairAttachment(root, directory, savedLog, prefix + '-retained.log'));
  return logs;
}

function exportWorkVerification(root, directory, attempt, prefix, threads, operations) {
  const { threadId, turnId } = attempt.result ?? {};
  const { file, ...provenance } = retainedGroupAttempt(root, attempt);
  const turn = findProofTurn(threads, { threadId, turnId }) ?? {};
  const proof = exportRepairAttachment(root, directory, file, prefix + '-proof.json');
  return {
    ...provenance,
    threadId,
    turnId,
    proof,
    logs: workVerificationLogs(root, directory, attempt, turn, prefix),
    operations,
    ...(turn.id ? {} : { logsUnavailable: 'The original proof turn is unavailable.' }),
  };
}

function uniqueRepairFiles(files) {
  return [...new Map(files.map((file) => [JSON.stringify([file.path, file.sha256]), file])).values()];
}

function readRepairManifest(root, file) {
  try {
    const { logs } = JSON.parse(readRetroEvidence(root, file));
    requireThat(Array.isArray(logs) && logs.every((log) => log && typeof log === 'object'), 'Invalid repair logs.');
    return { logs };
  } catch (error) {
    return { gap: { path: file.path, sha256: file.sha256, unavailable: error.message } };
  }
}

function exportRepair(root, directory, entries, repairIndex) {
  const [{ attemptId, file }] = entries;
  const issueIds = [...new Set(entries.flatMap((entry) => entry.issueIds).filter(Boolean))];
  const manifests = uniqueRepairFiles(entries.map((entry) => entry.file)).map((source) =>
    readRepairManifest(root, source)
  );
  const evidenceGaps = manifests.map(({ gap }) => gap).filter(Boolean);
  const linked = { attemptId, ...file.repairTurn, issueIds };
  if (evidenceGaps.length === manifests.length)
    return { ...linked, unavailable: evidenceGaps[0].unavailable, evidenceGaps };
  return {
    ...linked,
    logs: uniqueRepairFiles(manifests.flatMap(({ logs }) => logs ?? [])).map((log, index) =>
      exportRepairAttachment(root, directory, log, `repair-${repairIndex}-command-${index + 1}.log`)
    ),
    ...(evidenceGaps.length && { evidenceGaps }),
  };
}

async function retainReview(ctx, intent) {
  try {
    await ctx.retainEffect?.(intent);
  } catch {
    ctx.onProgress?.('Could not save the Retro recovery record. Continuing with normal result recording.\n', true);
  }
}

export async function runRetro(service, ctx, create = createDiscussionRuntime) {
  const requests = Array.from({ length: 12 }, () => randomUUID());
  let recording;
  let ended = false;
  const session = create(undefined, {
    root: service.root,
    model: ctx.attempt?.modelSettings?.model,
    onEvent(event) {
      if (ended) return;
      ctx.onEvent?.(event);
      if (event.method === 'turn/started') {
        const { threadId, turn } = event.params;
        recording = retainReview(ctx, { threadId, turnId: turn.id, requests, evidence });
      }
    },
  });
  const evidence = [];
  const progress = (text) => ctx.onProgress?.(text + '\n', true);
  let phase = 'collecting issue history';
  let timer;
  let abort;
  try {
    const expired = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            Object.assign(Error(`Retro timed out while ${phase}. The issue history is still available for a retry.`), {
              evidence,
            })
          ),
        5 * 60_000
      );
      abort = () => reject(ctx.signal.reason);
      ctx.signal.addEventListener('abort', abort, { once: true });
    });
    const review = async () => {
      progress('Collecting issue history for Retro.');
      const history = await retroHistory(service, ctx);
      requireThat(!ended, 'The Retro attempt ended before the history was ready.');
      const { index, reference } = retroEvidence(service.root, history);
      evidence.push({ ...reference, key: 'retro-input', label: 'Complete retro input evidence' });
      phase = 'starting the review session';
      progress('Starting the Retro review session.');
      await session.begin(
        {
          task: 'Run an issue retrospective.',
          issueCheckout: ctx.flow.workspace?.checkout,
          evidence: reference,
        },
        [
          ctx.definition.prompt,
          'Use the issue report, timeline, attempts, and linked Codex turns as evidence. Preserve order within each thread. Use recorded repair attempt and turn IDs to link repairs before using timestamps for other events. State missing history and unclear ordering.',
          'The evidence index links to the report, timeline, attempts, linked Codex turns, Boss batch contribution receipts, revision-specific Close delivery evidence, repair command logs, merge repair revisions, Merge timing intervals and unknown gaps, per-attempt PostgreSQL failures and coordination receipt matches, CI runs and failure attachments, delivery receipts with matching repair browser proof, group verification history, and the child proof snapshot from Close. Search and read relevant ranges across the history, including earlier attempts. Inspect relevant project files and recent Git work when useful. Cite evidence paths/revisions, distinguish observations from claims, and state which evidence was unavailable or not inspected.',
          'Write the summary for the source issue report. Use plain language and short Markdown paragraphs or bullets to explain what happened, what problems you found, and why they mattered. The report adds the heading and any follow-up links. Classify each follow-up as investigation for an open question, bug for a defect, or feature for an improvement. An empty recommendation list is valid. Do not claim model descriptions prove actual checks, merge or acceptance.',
        ].join('\n\n')
      );
      if (ended) return;
      ctx.signal.throwIfAborted();
      phase = 'reviewing issue history';
      progress('Reviewing the issue history.');
      return session.ask(JSON.stringify(index), [], retroSchema);
    };
    ctx.signal.throwIfAborted();
    const result = retroOutcome(await Promise.race([expired, review()]), evidence, requests);
    await recording;
    await retainReview(ctx, { completed: result });
    return result;
  } finally {
    ended = true;
    clearTimeout(timer);
    ctx.signal.removeEventListener('abort', abort);
    session.close();
  }
}

function retroOutcome(text, evidence, requests) {
  const result = parseRetroResult(text);
  requireThat(
    result.recommendations.length <= 12 &&
      result.recommendations.every((item) =>
        ['title', 'description', 'reason', 'verification'].every(
          (key) => typeof item?.[key] === 'string' && item[key].trim()
        )
      ),
    'Retro returned invalid follow-up issues.'
  );
  return {
    evidence,
    summary: redactValue(result.summary),
    recommendations: result.recommendations.map((item, index) => ({
      ...redactValue(item),
      requestId: requests[index],
    })),
  };
}
export async function confirmedRetro(service, intent) {
  if (intent.completed) return { summary: intent.completed.summary, result: intent.completed };
  const { threadId, turnId, evidence, requests } = intent;
  if (![threadId, turnId].every(Boolean)) return;
  await service.codex.ready();
  const { thread } = await service.codex.call('thread/read', { threadId, includeTurns: true });
  if (thread.id !== threadId) return;
  return completedReview(thread, turnId, evidence, requests);
}
function completedReview(thread, id, evidence, requests) {
  const turn = thread.turns.find((t) => t.id === id);
  if (turn?.status !== 'completed') return;
  const message = turn.items.findLast((item) => item.type === 'agentMessage');
  if (!message) return;
  const result = retroOutcome(message.text, evidence, requests);
  return { summary: result.summary, result };
}
