import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { z } from 'zod';
import { digest, requireThat, writeJson } from './common.mjs';
import { redactValue } from './activity.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { coversFocusedCommands } from './flow-browser-evidence.mjs';

function readEvidence(root, file) {
  if (!file) return;
  try {
    const path = retainedEvidencePath(root ?? dirname(file.path), file.path, file.sha256);
    return JSON.parse(readFileSync(path));
  } catch {
    // Historical records may be unavailable on this runner.
  }
}

const repairBrowserObservation = z.object({
  sourceCommit: z.string(),
  sourceTree: z.string().optional(),
  sourceDiff: z.string(),
  sourceClean: z.boolean().optional(),
  sourceEnvironment: z.record(z.string(), z.string()).optional(),
  fixture: z.string().min(1),
  command: z.array(z.string()).optional(),
  scenarios: z.array(z.object({ result: z.object({ head: z.string().min(1), revision: z.string().min(1) }) })).min(1),
});

export function repairBrowserProof(file, { commit, tree }, { attemptId, round }) {
  const parsed = repairBrowserObservation.safeParse(readEvidence(null, file));
  if (!parsed.success) return;
  const { sourceCommit, sourceTree, sourceEnvironment, fixture, sourceDiff, sourceClean, command } = parsed.data;
  const proof = {
    attemptId,
    round,
    sourceCommit,
    sourceTree,
    environment: { ...sourceEnvironment, fixture },
    command,
    file,
  };
  return repairProofForCandidate(proof, { commit, tree }, sourceClean === false || Boolean(sourceDiff));
}

function repairProofForCandidate(proof, { commit, tree }, dirty) {
  if (dirty)
    return { ...proof, qualification: 'The browser fixture passed while its parent checkout had uncommitted changes.' };
  const sourceTree = proof.sourceTree ?? tree;
  if (receiptMatches({ commit: proof.sourceCommit, tree: sourceTree }, commit, tree)) return { ...proof, sourceTree };
}

function matchingRepairBrowserProof(root, proof = {}, { commit, tree }) {
  if (proof.qualification || !receiptMatches({ commit: proof.sourceCommit, tree: proof.sourceTree }, commit, tree))
    return false;
  return cleanRepairSource(readEvidence(root, proof.file) ?? {}, commit, tree);
}

function cleanRepairSource(observation, commit, tree) {
  const { sourceCommit, sourceTree = tree, sourceClean, sourceDiff } = observation;
  return sourceCommit === commit && sourceTree === tree && sourceClean !== false && sourceDiff === '';
}

export function priorRepairBrowserProof(root, attempts, candidate) {
  return repairIndexes(attempts)
    .flatMap((index) => readEvidence(root, index)?.attempts ?? [])
    .findLast(({ browserProof }) => matchingRepairBrowserProof(root, browserProof, candidate))?.browserProof;
}

export function previousRepairRevisions(root, attempts) {
  return attempts
    .filter(({ invalidatedAt }) => !invalidatedAt)
    .flatMap((attempt) => attemptRepairRevisions(root, attempt));
}

function attemptRepairRevisions(root, attempt) {
  const history = readEvidence(root, repairIndexes([attempt]).at(-1));
  if (!history || history.attemptId !== attempt.id) return [];
  return history.attempts.flatMap((repair) => repairRevision(attempt.id, repair));
}

function repairRevision(attemptId, { round, failure, repairedRevision, browserProof }) {
  if (!repairedRevision || repairedRevision.tree === failure.revision.tree) return [];
  return [{ attemptId, round, before: failure.revision, candidate: repairedRevision, browserProof }];
}

export function pausedMergeRepair(root, attempts = [], head) {
  const attempt = attempts.findLast(hasRepairOutcome);
  if (['blocked', 'stopped'].includes(attempt?.status)) return pausedRepairFromAttempt(root, attempt, head);
}

function pausedRepairFromAttempt(root, attempt, head) {
  if (attempt.invalidatedAt) return;
  const history = readEvidence(root, repairIndexes([attempt]).at(-1));
  if (history?.attemptId === attempt.id) return pausedRepairFailure(history.attempts.at(-1), head, attempt.id);
}

function hasRepairOutcome({ status, evidence }) {
  return status === 'completed' || evidence?.some(({ label }) => label === 'Merge repair index');
}

function repairIndexes(attempts = []) {
  return attempts.flatMap(({ evidence = [] }) => evidence.filter(({ label }) => label === 'Merge repair index'));
}

function pausedRepairFailure(repair, head, attemptId) {
  if (repair && repair.failedHead === head && repair.checkoutFingerprint) return pausedRepairContext(repair, attemptId);
}

function pausedRepairContext(repair, attemptId) {
  const resumedFrom = pausedRepairTurn(repair, attemptId) ?? repair.failure.resumedFrom;
  if (resumedFrom) return { ...repair.failure, checkoutFingerprint: repair.checkoutFingerprint, resumedFrom };
}

function pausedRepairTurn(repair, attemptId) {
  const { threadId, turnId } = repair.conversation ?? {};
  if (threadId && turnId) return { attemptId, round: repair.round, threadId, turnId };
}

export function repairInterrupted({ code, terminalStatus }) {
  return code === 'PROVIDER_PAUSED' || terminalStatus === 'interrupted';
}

export function receiptRepairBrowserProof(root, receipt, candidate) {
  const proof = readEvidence(root, receipt)?.repairBrowserProof;
  if (matchingRepairBrowserProof(root, proof, candidate)) return proof;
}

const repairChildRows = z.array(
  z.object({
    id: z.string(),
    status: z.enum(['passed', 'failed']),
    observation: z.string().trim().min(1),
    nextAction: z.string().trim().min(1).optional(),
    focusedTests: z.array(z.array(z.string())).optional(),
  })
);

export function repairChildObservations(root, proof, { head, tree }) {
  if (!proof) return [];
  const { sourceCommit, sourceTree, subIssueProof } = readEvidence(root, proof.file) ?? {};
  if (receiptMatches({ commit: sourceCommit, tree: sourceTree }, head, tree)) return parseRepairChildren(subIssueProof);
  return [];
}

function parseRepairChildren(rows) {
  const parsed = repairChildRows.safeParse(rows);
  if (parsed.success && new Set(parsed.data.map(({ id }) => id)).size === parsed.data.length) return parsed.data;
  return [];
}

export function receiptFeatureProof(root, receipt, { head, tree }) {
  const data = readEvidence(root, receipt) ?? {};
  if (receiptMatches(data.candidate, head, tree)) return deliveryFeatureProof(root, data, data.featureProof?.repairs);
}

export function deliveryFeatureProof(root, receipt, repairs = []) {
  if (!repairs.length) return;
  const { workProof, browserReplays = [], candidate, repairBrowserProof } = receipt;
  const commands = workProof.attempts.flatMap(({ focusedTests = [] }) => focusedTests);
  return {
    requested: workProof.requested,
    commands,
    repairs: repairs.map((repair) => ({
      ...repair,
      featureCheck: featureCheck(root, repair.candidate, commands, browserReplays, repair.browserProof),
    })),
    current: featureCheck(root, candidate, commands, browserReplays, repairBrowserProof),
  };
}

function featureCheck(root, candidate, required, replays, repair) {
  const replay = replays.findLast((entry) => replayCandidateMatches(entry, candidate.commit, candidate.tree));
  return (
    passingFeatureReplay(root, candidate, required, replay) ??
    passingRepairReplay(root, candidate, required, repair) ??
    outstandingFeatureCheck(candidate, replay)
  );
}

function passingFeatureReplay(root, candidate, required, replay) {
  if (!replayMatches(replay, candidate.commit, candidate.tree) || !coversFocusedCommands(replay.command, required))
    return;
  if (verifiedReplay(root, replay, candidate.commit, candidate.tree))
    return {
      candidate,
      command: replay.command,
      scenarios: replay.scenarios,
      status: 'passed',
      evidence: replay.results,
    };
}

function passingRepairReplay(root, candidate, required, repair) {
  if (!matchingRepairBrowserProof(root, repair, candidate)) return;
  const { command, scenarios } = readEvidence(root, repair.file);
  if (sameFeatureCommands(command, required) && passingScenarios(scenarios))
    return { candidate, command, scenarios, status: 'passed', evidence: repair.file };
}

function sameFeatureCommands(command, required) {
  return required.length && required.every((check) => JSON.stringify(command) === JSON.stringify(check));
}

function passingScenarios(scenarios) {
  return Array.isArray(scenarios) && scenarios.length > 0 && scenarios.every(({ passed }) => passed === true);
}

function outstandingFeatureCheck(candidate, { command, scenarios, exit } = {}) {
  return {
    candidate,
    command,
    scenarios,
    status: 'outstanding',
    reason: exit
      ? 'The focused replay failed.'
      : 'No retained passing replay covers the requested feature on this tree.',
  };
}

export function exactDeliveryReceipt(root, flow, { head, tree, pr, revision }) {
  const attempts = [...flow.blocks, ...(flow.retiredBlocks ?? [])]
    .filter(({ kind }) => kind === 'merge')
    .flatMap(({ attempts }) => attempts)
    .filter(({ status }) => status === 'completed');
  const results = [flow.merged, ...attempts.map(({ result }) => result)]
    .filter(Boolean)
    .filter((result) => result.pr === pr && result.head === head && result.revision === revision);
  const match = results.findLast(({ deliveryReceipt }) =>
    receiptMatches(readEvidence(root, deliveryReceipt)?.candidate, head, tree)
  );
  return match?.deliveryReceipt;
}

export function receiptBrowserReplay(root, receipt, { head, tree }) {
  const { browser, candidate } = readEvidence(root, receipt) || {};
  if (!receiptMatches(candidate, head, tree)) return;
  if (replayMatches(browser, head, tree)) return verifiedReplay(root, browser, head, tree);
}

function verifiedReplay(root, browser, head, tree) {
  const result = readEvidence(root, browser.results);
  if (observedReplayMatches(result, head, tree) && replayLogRetained(root, browser.log)) return browser;
}

function receiptMatches(candidate, head, tree) {
  return tree && candidate?.commit === head && candidate.tree === tree;
}

function replayMatches(browser = {}, head, tree) {
  return replayCandidateMatches(browser, head, tree) && browser.exit === 0;
}

function replayCandidateMatches(browser, head, tree) {
  return browser.candidate?.head === head && browser.candidate?.tree === tree;
}

function observedReplayMatches(result = {}, head, tree) {
  if (result.passed !== true || !result.candidate) return false;
  return observedCandidateMatches(result.candidate, head, tree);
}

function observedCandidateMatches(candidate, head, tree) {
  return candidate.clean !== false && candidate.revision === head && candidate.tree === tree;
}

function replayLogRetained(root, log) {
  try {
    return Boolean(retainedEvidencePath(root, log.path, log.sha256));
  } catch {
    return false;
  }
}

export function mergeRepairHistory(folder, attemptId, log) {
  const attempts = [];
  const attachments = new Map();
  let delivery;
  const index = join(folder, 'repair-index.json');
  const save = () => writeJson(index, { attemptId, attempts, delivery });
  function validate(file) {
    requireThat(
      lstatSync(file.path, { throwIfNoEntry: false })?.isFile() && digest(readFileSync(file.path)) === file.sha256,
      'Merge repair evidence is missing or has changed: ' + file.path
    );
  }
  function validateAttachments() {
    for (const file of attachments.values()) validate(file);
  }
  function retainAttachments(record, outcome) {
    const files = [record.log, record.result, ...(outcome.failureEvidence ?? []), ...(outcome.evidence ?? [])];
    for (const file of files.filter(Boolean)) attachments.set(file.path, file);
  }
  return {
    start(round, revision, error) {
      const directory = join(folder, 'repair-' + round);
      mkdirSync(directory, { mode: 0o700 });
      const record = {
        round,
        failedHead: revision.commit,
        startedAt: new Date().toISOString(),
        failure: {
          message: error.message,
          revision,
          ciRuns: error.githubRuns ?? [],
          ciFailure: error.ciFailure,
          resumedFrom: error.resumeRepair,
        },
        log: existsSync(log) ? retainRepairFile(directory, 'merge.log', readFileSync(log)) : null,
        conversation: {},
      };
      attempts.push(record);
      save();
      return {
        folder: directory,
        conversation: record.conversation,
        finish(outcome) {
          record.finishedAt = new Date().toISOString();
          record.failure.evidence = outcome.failureEvidence;
          record.failure.checks = outcome.failedChecks;
          record.failure.handoff = outcome.failureHandoff;
          record.failure.handoffEventId = outcome.handoffEventId;
          record.checkoutFingerprint = outcome.checkoutFingerprint;
          record.candidate = outcome.candidate;
          record.repairedRevision = outcome.repairedRevision;
          record.browserProof = outcome.browserProof;
          record.result = retainRepairFile(
            directory,
            'result.json',
            JSON.stringify({ ...outcome, conversation: record.conversation }, null, 2) + '\n'
          );
          retainAttachments(record, outcome);
          save();
        },
      };
    },
    complete(result) {
      validateAttachments();
      delivery = result;
      save();
    },
    get hasRepairs() {
      return attempts.length > 0;
    },
    revisions() {
      return attempts.flatMap((repair) => repairRevision(attemptId, repair));
    },
    browserProof(candidate) {
      return attempts
        .map(({ browserProof }) => browserProof)
        .findLast((proof) => matchingRepairBrowserProof(null, proof, candidate));
    },
    validateAttachments,
    evidence() {
      return attempts.length ? [{ path: index, label: 'Merge repair index', sha256: digest(readFileSync(index)) }] : [];
    },
  };
}

function retainRepairFile(folder, name, bytes) {
  const path = join(folder, name);
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
  return { path, sha256: digest(bytes) };
}

function repairEvidenceContents(file, path) {
  const bytes = readFileSync(path);
  requireThat(!file.sha256 || digest(bytes) === file.sha256, 'Merge repair source evidence changed: ' + file.path);
  if (basename(path) === 'trace.zip' && file.label === 'trace.zip') return { contents: bytes, extension: 'zip' };
  return { contents: redactValue(bytes.toString('utf8')), extension: 'txt' };
}

export function retainMergeRepairEvidence(root, checkout, attemptId, error, round, directory) {
  const folder = join(checkout, '.issues/evidence', `merge-repair-${attemptId}-${round}`);
  mkdirSync(folder, { recursive: true });
  const roots = [root, checkout].map((path) => realpathSync(join(path, '.issues')) + sep);
  const retained = new Map();
  const copies = [];
  function retain(file) {
    if (retained.has(file.path)) return retained.get(file.path);
    const original = realpathSync(file.path);
    requireThat(
      roots.some((base) => original.startsWith(base)),
      'Merge repair evidence is outside retained issue records.'
    );
    const { contents, extension } = repairEvidenceContents(file, original);
    const name = `evidence-${retained.size}.${extension}`;
    const { path } = retainRepairFile(folder, name, contents);
    const copy = retainRepairFile(directory, name, contents);
    const saved = { ...file, ...copy, originalPath: file.path };
    copies.push(saved);
    const result = { worker: { ...saved, path }, copy: saved };
    retained.set(file.path, result);
    return result;
  }
  const { reports, evidence } = verificationRecords(error);
  for (const file of evidence) retain(file);
  const failedChecks = failedCheckRecords(reports, retain, error.retainedChecks);
  return {
    evidence: [...retained.values()].map(({ worker }) => worker),
    failedChecks: failedChecks.map((check) => ({ ...check, log: check.log?.worker.path })),
    recordedChecks: failedChecks.map((check) => ({ ...check, log: check.log?.copy })),
    copies,
  };
}

function verificationRecords(error) {
  const reports = error.verificationFailure?.summaries ?? [];
  const evidence = [...(error.evidence ?? []), ...reports.map((path) => ({ path, label: 'Verification summary' }))];
  return { reports, evidence };
}

function failedCheckRecords(reports, retain, retained) {
  if (retained) return retained.map((check) => ({ ...check, log: check.log && retain(check.log) }));
  return reports.flatMap((path) => {
    const report = JSON.parse(readFileSync(retain({ path }).worker.path, 'utf8'));
    return (report.checks ?? [])
      .filter((check) => !check.passed)
      .map((check) => ({
        name: check.name,
        command: check.command,
        exit: check.exit,
        reasons: check.reasons,
        log: check.log && retain({ path: check.log, label: `Failed ${check.name} check` }),
      }));
  });
}

function checkFailureSignature(path) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  return report.checks
    .filter((check) => !check.passed)
    .map((check) => {
      const log = check.log ? readFileSync(check.log, 'utf8') : '';
      const failures = log
        .split('\n')
        .filter((line) => /^(?:not ok |✖ |AssertionError|Error:|locator\.\w+:|\s*- waiting for locator)/.test(line));
      return { name: check.name, reasons: check.reasons, failures };
    });
}

export function verificationFailureKey(error) {
  const reports = error.verificationFailure?.summaries;
  return reports?.length ? JSON.stringify(reports.flatMap(checkFailureSignature)) : error.blockerKey;
}

export function verificationFailureMessage(error) {
  if (!error.verificationFailure) return error.message;
  const names = failedVerificationNames(error.verificationFailure);
  return 'Tests or verification checks failed' + (names.length ? ` (${names.join(', ')})` : '') + '. ' + error.message;
}

function failedVerificationNames(failure) {
  const names = (failure.summaries ?? []).flatMap((path) =>
    JSON.parse(readFileSync(path, 'utf8'))
      .checks.filter((check) => !check.passed)
      .map((check) => check.name)
  );
  return [...new Set(names)];
}
