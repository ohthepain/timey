import {
  browserReplayBelongs,
  deliveryBrowserReplay,
  requiresFocusedBrowserArchive,
  proofJson,
  readProofAttachment,
  receiptBrowserSources,
  repairRoundReplays,
  receiptBrowserReplays,
  retainedBrowserReplay,
} from './delivery-proof-revisions.mjs';
import { legacyBrowserProofRequirements, requestedBrowserVerdicts } from './boss-batch-proof.mjs';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { z } from 'zod';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { redactValue } from './activity.mjs';
import { recoveredMergeReplays } from './recovered-merge-replays.mjs';
import { mergeAttempts } from './flow-block-data.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { coversFocusedCommands } from './flow-browser-evidence.mjs';
import { browserCommand, flowBrowserCommand, workFocusedCommands } from './flow-focused-evidence.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';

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

function interruptedReport(root, folder, attempt, label, name) {
  const file = attempt.evidence?.findLast((item) => item.label === label);
  if (file) return readEvidence(root, file) ?? {};
  return localAttemptReport(folder, attempt, name);
}

function localAttemptReport(folder, attempt, name) {
  if (!/^[a-zA-Z0-9_-]+$/.test(attempt.id)) return;
  const path = join(realpathSync(dirname(folder)), attempt.id, name);
  if (!existsSync(path)) return;
  requireThat(realpathSync(path) === path, 'Unexpected repair report path.');
  return JSON.parse(readFileSync(path));
}

function failedMember(interval, before) {
  return [
    interval.status === 'failed',
    interval.phase === 'focused-command',
    interval.revision === before.commit,
    interval.tree === before.tree,
    interval.target === before.comparisonTarget,
    interval.replay?.log?.label === 'Focused Boss check output',
  ].every(Boolean);
}

function recoverMemberChecks(timing, attempt, failure) {
  if (timing?.attemptId !== attempt.id) return [];
  const checks = timing.intervals.filter((item) => failedMember(item, failure.revision)).map((item) => item.replay);
  const logs = new Set(failure.evidence.map((file) => file.sha256));
  if (!checks.some((check) => logs.has(check.log.sha256))) return [];
  return checks.map(({ command, log, exit }) => ({ command, log, exit, name: command.join(' ') }));
}

function needsMemberLogs(checks, failure) {
  return !checks.length && failure.message.startsWith('Shared PR check failed:');
}

function interruptedRevision(root, folder, attempt, report) {
  if (report.attemptId !== attempt.id) return;
  const round = report.attempts.at(-1);
  const [repair] = repairRevision(attempt.id, round);
  if (!repair) return;
  if (needsMemberLogs(repair.pushChecks, round.failure)) {
    const timing = interruptedReport(root, folder, attempt, 'Merge timing', 'merge-timing.json');
    repair.pushChecks = recoverMemberChecks(timing, attempt, round.failure);
  }
  return repair;
}

function canResumeRepair(attempt) {
  return !attempt.invalidatedAt && ['uncertain', 'blocked', 'failed', 'stopped'].includes(attempt.status);
}

function latestInterruptedRepair(root, folder, attempts) {
  for (const attempt of attempts.toReversed()) {
    if (!canResumeRepair(attempt)) return;
    const report = interruptedReport(root, folder, attempt, 'Merge repair index', 'repair-index.json');
    if (report) return interruptedRevision(root, folder, attempt, report);
  }
}

export function restartRepair(root, folder, attempts) {
  try {
    return latestInterruptedRepair(root, folder, attempts);
  } catch {
    // An incomplete report cannot narrow verification.
  }
}

function repairHistory(root, attempt) {
  const file = repairIndexes([attempt]).at(-1);
  const history = readEvidence(root, file);
  return { file, rounds: history && history.attemptId === attempt.id ? history.attempts : [] };
}

function budgetRounds(root, folder, attempt) {
  if (!attempt.id) return [];
  const history = interruptedReport(root, folder, attempt, 'Merge repair index', 'repair-index.json');
  if (history?.attemptId !== attempt.id) return [];
  return history.attempts.filter((row) => row.failure.repairKey && !row.interrupted && !row.diagnosisOnly);
}
export function previousRepairBudgets(root, attempts = [], folder) {
  const result = new Map();
  for (const attempt of attempts.filter((entry) => !entry.invalidatedAt)) {
    for (const { failure } of budgetRounds(root, folder, attempt)) {
      const trees = result.get(failure.repairKey) ?? [];
      result.set(failure.repairKey, [...trees, failure.revision.tree]);
    }
  }
  return result;
}

function attemptRepairRevisions(root, attempt) {
  const { file, rounds } = repairHistory(root, attempt);
  return rounds.flatMap((repair) =>
    repairRevision(attempt.id, repair, file).map((revision) => ({
      ...revision,
      browserFixture: repairRoundBrowserFixture(root, attempt.id, repair),
    }))
  );
}

function pushChecks(failure) {
  return failure.skipFocusedReplay ? failure.checks : repairReplayChecks(failure);
}

function repairRevision(attemptId, { round, failure, repairedRevision, browserProof, replays, conversation }, file) {
  if (!repairedRevision || repairedRevision.tree === failure.revision.tree) return [];
  const { threadId, turnId } = conversation ?? {};
  return [
    {
      attemptId,
      round,
      repairAttemptId: attemptId + '-repair-' + round,
      evidence: [file].filter(Boolean),
      before: failure.revision,
      failedChecks: repairReplayChecks(failure),
      pushChecks: pushChecks(failure),
      candidate: repairedRevision,
      browserProof,
      replays,
      repairOrigin: { attemptId, round, threadId, turnId },
    },
  ];
}

export function repairRoundBrowserFixture(root, attemptId, { round, repairedRevision, result }) {
  if (!repairedRevision) return;
  const files = operationResultFiles(readEvidence(root, result));
  for (const file of files) {
    const data = readEvidence(root, file);
    const fixture = cleanRoundFixture(data, repairedRevision);
    if (fixture) return { ...fixture, file, attemptId, round, repairAttemptId: `${attemptId}-repair-${round}` };
  }
}

function operationResultFiles({ evidence = [] } = {}) {
  return evidence.filter(({ label }) => label === 'Recorded operation result');
}

function cleanRoundFixture(data, revision) {
  const { commit: sourceCommit, tree: sourceTree } = revision;
  const context = roundFixtureContext(data ?? {}, revision);
  if (context) return { sourceCommit, sourceTree, ...context, repairFixture: true };
}

function roundFixtureContext({ candidate, results, command, ...fixture }, { commit, tree }) {
  if (candidate) {
    const clean = [candidate.clean === true, Array.isArray(results), observedCandidateMatches(candidate, commit, tree)];
    if (clean.every(Boolean)) return { command };
  } else if (cleanLegacyFixture(fixture, commit, tree)) {
    return { environment: { ...fixture.sourceEnvironment, fixture: fixture.fixture } };
  }
}

function cleanLegacyFixture(data, commit, tree) {
  const { scenarios, observations, sourceDiff = '', ...source } = data;
  return [
    source.sourceClean === true,
    source.sourceTree === tree,
    cleanRepairSource({ ...source, sourceDiff }, commit, tree),
    typeof source.fixture === 'string',
    [scenarios, observations].some(Array.isArray),
  ].every(Boolean);
}

function repairReplayChecks({ skipFocusedReplay, checks = [], evidence = [] }) {
  if (skipFocusedReplay) return [];
  const jobs = evidence
    .filter(({ label }) => label?.startsWith('Failed GitHub job output'))
    .map((log) => ({ name: 'github-job', log }));
  return [...checks, ...jobs];
}

export function pausedMergeRepair(root, attempts = [], head) {
  const attempt = attempts.findLast(hasRepairOutcome);
  if (['blocked', 'stopped'].includes(attempt?.status)) return pausedRepairFromAttempt(root, attempt, head);
}

function pausedRepairFromAttempt(root, attempt, head) {
  if (attempt.invalidatedAt) return;
  const file = repairIndexes([attempt]).at(-1);
  const history = readEvidence(root, file);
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

export function focusedRepairChildren(root, { blocks, retiredBlocks = [] }, { head, tree }) {
  const attempts = mergeAttempts({ blocks: [...retiredBlocks, ...blocks] });
  for (const attempt of attempts.reverse()) {
    if (attempt.invalidatedAt) continue;
    const { rounds } = repairHistory(root, attempt);
    const match = rounds.findLast(({ repairedRevision }) => receiptMatches(repairedRevision, head, tree));
    if (match) return focusedRoundChildren(root, attempt.id, match, head, tree);
  }
  return new Map();
}

function committedRepairEvidence(root, result, head, tree) {
  const { candidate, repairedRevision, status, evidence = [] } = readEvidence(root, result) ?? {};
  const matches = [
    status === 'committed',
    candidate === head,
    receiptMatches(repairedRevision, head, tree),
    Array.isArray(evidence),
  ];
  if (matches.every(Boolean)) return evidence;
  return [];
}

function focusedRoundChildren(root, attemptId, { round, result }, head, tree) {
  const evidence = committedRepairEvidence(root, result, head, tree);
  const file = evidence.find(({ path = '' }) => basename(path).startsWith('artifact-subIssueProof-'));
  const logs = evidence.filter(({ label }) => label === 'Repair command log');
  if (!logs.length || !logs.every((log) => retainedProofFile(root, log))) return new Map();
  const source = { sourceCommit: head, sourceTree: tree, attemptId, round, file, logs };
  return new Map(parseRepairChildren(readEvidence(root, file)).map(({ id, ...row }) => [id, { ...row, ...source }]));
}

export function needsChildBrowserProof({ requestedProof }, verdict, observation) {
  const commands = workFocusedCommands([verdict, observation]);
  return commands.some(browserCommand) || legacyBrowserProofRequirements({ requested: requestedProof }).length > 0;
}

export function receiptFeatureProof(
  root,
  receipt,
  { head, tree },
  { issueId, flow, delivered, workProof, repairs, boss, includeChildRequirements = true, closeReplays = [] } = {}
) {
  const candidate = { commit: head, tree };
  const data = matchingFeatureReceipt(root, receipt, candidate, { issueId, flow, delivered, boss });
  const proof = receiptWorkProof(workProof, data.workProof, boss);
  const summary = deliveryFeatureProof(
    root,
    {
      ...data,
      focusedReplays: [...(data.focusedReplays ?? []), ...closeReplays],
      candidate,
      delivered: delivered ?? data.delivered,
      workProof: featureWorkProof(proof, includeChildRequirements),
    },
    recordedFeatureRepairs(data, repairs),
    boss
  );
  return summary ?? emptyFeatureSummary(data, includeChildRequirements);
}

function receiptWorkProof(workProof, recorded, boss) {
  if (boss) return bossWorkRequirements(workProof, recorded, boss.commands);
  const proof = recorded ?? workProof;
  return withTutorialCheck(proof, workProof);
}

function withTutorialCheck(proof, { tutorialRecovery: recovery } = {}) {
  if (!recovery) return proof;
  return { ...proof, attempts: [...proof.attempts, { focusedTests: [recovery.command] }] };
}

function featureWorkProof(workProof, includeChildRequirements) {
  return workProof && !includeChildRequirements ? { ...workProof, requirements: [] } : workProof;
}

function emptyFeatureSummary(receipt, includeChildRequirements) {
  if (!includeChildRequirements && receipt.featureProof) return { outstandingHosted: [] };
}

function bossWorkRequirements(work = {}, recorded = {}, commands) {
  const attempts = [...workAttempts(work), ...workAttempts(recorded)];
  const ordered = [...orderedWork(work), ...orderedWork(recorded)];
  const required = [...commands, ...ordered.map(({ command }) => command)];
  return {
    ...work,
    focusedScopeRecorded: required.length > 0 || attempts.some(({ focusedTests }) => Array.isArray(focusedTests)),
    hostedProof: [
      ...new Map(
        [...(recorded.hostedProof ?? []), ...(work.hostedProof ?? [])].map((row) => [row.check, row])
      ).values(),
    ],
    openBrowserReplays: ordered,
    attempts: [...attempts, { focusedTests: required }],
  };
}

function workAttempts({ attempts = [] }) {
  return attempts;
}

function orderedWork({ openBrowserReplays = [], attempts = [] }) {
  return [...openBrowserReplays, ...attempts.flatMap(({ orderedBrowserReplay }) => orderedBrowserReplay ?? [])];
}

function matchingFeatureReceipt(root, receipt, { commit, tree }, { issueId, flow, delivered, boss }) {
  if ([!receipt, !boss, flow].every(Boolean))
    return { focusedReplays: recoveredMergeReplays(root, issueId, flow, { head: commit, tree }, delivered) };
  const data = readEvidence(root, receipt);
  return receiptMatches(data?.candidate, commit, tree) ? data : {};
}

function recordedFeatureRepairs(data, repairs) {
  return data.featureProof?.repairs ?? repairs;
}

export function deliveryFeatureProof(root, receipt, repairs = recordedFeatureRepairs(receipt, []), boss) {
  const { workProof, candidate, delivered = candidate } = receipt;
  if (!workProof) return;
  const commands = workFocusedCommands(workProof.attempts);
  const outstandingHosted = outstandingHostedChecks(workProof);
  const requestedBrowser = browserProofRequirements(workProof);
  if (
    !needsFeatureProof({
      boss,
      outstandingHosted,
      requestedBrowser,
      workProof,
      candidate,
      delivered,
      commands,
      repairs,
    })
  )
    return;
  const retainedWork = workProof.attempts.filter(
    ({ focusedTests, file }) => focusedTests?.length && retainedProofFile(root, file)
  );
  const replay = { workProof, commands, replays: receiptReplays(receipt) };
  const timeline = featureTimeline(root, receipt, delivered, repairs, replay);
  const current = boss ? deliveredBossChecks(root, delivered, replay, boss, repairs) : timeline.current;
  return {
    requested: workProof.requested,
    commands,
    retainedWork,
    outstandingHosted,
    outstandingBrowser: featureBrowserGaps(root, receipt, delivered, requestedBrowser, repairs).filter(
      ({ command }) => !boss || !checkedByBoss(current, command)
    ),
    ...timeline,
    current,
  };
}

function checkedByBoss({ checks }, command) {
  return checks.some((check) => check.status === 'passed' && sameCommand(check.command, command));
}

function deliveredBossChecks(root, candidate, { workProof, commands, replays }, boss, repairs) {
  const sources = [
    ...repairRoundReplays(repairs),
    ...orderedWork(workProof),
    ...replays,
    ...receiptReplays(boss.receipt).filter((record) => batchReplaySource(boss.receipt, candidate, record)),
  ];
  const verify = deliveredTreeVerifier(boss.checkout, candidate);
  const verified = sources.filter(({ candidate: source = {} }) => verify(source.head ?? source.commit, source.tree));
  const work = workProof.attempts.filter(
    ({ head, tree, file, uncommitted }) => uncommitted !== true && verify(head, tree) && retainedProofFile(root, file)
  );
  const policy = candidateBrowserTestPolicy(boss.checkout, candidate.commit);
  const checks = commands.map((command) => bossFocusedCheck(root, command, verified, work, policy));
  return { candidate, checks, ...passingBrowserCheck(checks), ...bossFeatureStatus(workProof, checks) };
}

function batchReplaySource(receipt, delivered, replay) {
  return (
    (!replay.results && !flowBrowserCommand(replay.command)) ||
    browserReplayBelongs(replay, [delivered, ...receiptBrowserSources(receipt)])
  );
}

function bossFeatureStatus({ focusedScopeRecorded }, checks) {
  const status = focusedScopeRecorded
    ? featureStatus(checks)
    : { status: 'outstanding', reason: 'The required focused checks are unavailable.' };
  return { focusedScopeRecorded, ...status };
}

function deliveredTreeVerifier(checkout, candidate) {
  const trees = new Map([[candidate.commit, candidate.tree]]);
  return (commit, tree) => {
    if (!tree || tree !== candidate.tree) return false;
    if (!trees.has(commit)) trees.set(commit, verifiedSourceTree(checkout, commit));
    return trees.get(commit) === tree;
  };
}

function verifiedSourceTree(checkout, commit) {
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return localDeliveryIdentity(checkout, commit).tree;
}

function bossFocusedCheck(root, command, replays, work, policy) {
  const matching = replays
    .filter((replay) => bossReplayCovers(command, replay))
    .map((replay) => {
      const { head, commit = head, tree } = replay.candidate;
      return { command, replay, status: bossReplayStatus(root, { commit, tree }, replay, command, policy) };
    });
  return (
    matching.findLast(({ status }) => status === 'passed' || status === 'failed') ??
    passingFocusedWork(command, work) ?? { command, status: 'missing' }
  );
}

function passingFocusedWork(command, work) {
  if (browserCommand(command)) return;
  return passingCommandWork(command, work);
}

function bossReplayCovers(command, replay) {
  const { command: observed = [] } = replay;
  if (sameCommand(observed, command)) return true;
  if (replay.coverage) return Boolean(coveredScenarios(replay, command)?.length);
  return legacyBossCoverage(command, observed);
}

function legacyBossCoverage(command, observed) {
  return command.length === 3 && coversFocusedCommands(observed, [command]);
}

function bossReplayStatus(root, candidate, replay, command, policy) {
  if (!retainedProofFile(root, replay.log)) return 'missing';
  if (flowBrowserCommand(command)) return bossBrowserStatus(root, candidate, replay, command, policy);
  if (requiresFocusedBrowserArchive(replay)) return focusedProofStatus(root, replay);
  return bossCommandStatus(replay);
}

function bossCommandStatus({ selectedCases = [], ...replay }) {
  return selectedCases.length ? 'missing' : commandExitStatus(replay);
}

function bossBrowserStatus(root, candidate, replay, command, policy) {
  const observed = retainedBrowserReplay((ref) => readProofAttachment(root, ref), replay);
  if (observed.status === 'failed') return 'failed';
  if (observed.status !== 'passed' || !replayCandidateMatches(replay, candidate.commit, candidate.tree))
    return 'missing';
  return bossBrowserOutcome(observed.scenarios, replay, command, policy);
}

function bossBrowserOutcome(results, replay, command, policy) {
  const names = coveredScenarios(replay, command) ?? browserScenarioNames(policy, command);
  const status = browserScenarioStatus(results, names);
  if (status === 'passed' && sameCommand(replay.command, command)) return commandExitStatus(replay);
  return status;
}

function browserScenarioNames(policy, command) {
  try {
    return command
      .slice(2)
      .map((flag) => policy.scenarioName(flag))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function browserProofRequirements(workProof) {
  const { openBrowserReplays = [] } = workProof;
  return [
    ...legacyBrowserProofRequirements(workProof),
    ...openBrowserReplays.map(({ command }) => ({ command, check: command.join(' '), source: 'ordered-browser' })),
  ];
}

function needsFeatureProof({
  boss,
  outstandingHosted,
  requestedBrowser,
  workProof,
  candidate,
  delivered,
  commands,
  repairs,
}) {
  return (
    [boss, outstandingHosted.length, requestedBrowser.length].some(Boolean) ||
    requiresFeatureProof(workProof, candidate, delivered, commands, repairs)
  );
}

function featureBrowserGaps(root, receipt, delivered, requirements, repairs) {
  const { commit: head, tree } = deliveryReplayCandidate(receipt.candidate, delivered);
  const verification = receiptVerificationCandidate(receipt);
  const verificationCommit = tree === verification.tree ? verification.commit : undefined;
  return requestedBrowserVerdicts(root, receipt, { head, tree, verificationCommit }, requirements, repairs).filter(
    ({ status }) => status !== 'satisfied'
  );
}

function outstandingHostedChecks(workProof) {
  return [
    ...(workProof.hostedProof ?? []),
    ...(workProof.requirements ?? []).filter(({ status }) => status !== 'satisfied'),
  ];
}

function featureTimeline(root, { candidate, fullSuite, repairBrowserProof }, delivered, repairs, replay) {
  const replays = [...repairRoundReplays(repairs), ...replay.replays];
  return {
    repairs: repairs.map((repair) => ({
      ...repair,
      featureCheck: featureCheck(
        root,
        repair.candidate,
        { ...replay, replays: repair.replays ?? replays },
        repair.browserProof
      ),
    })),
    current: featureCheck(root, delivered, { ...replay, replays }, repairBrowserProof, [
      deliveryReplayCandidate(candidate, delivered),
      deliveryReplayCandidate(receiptVerificationCandidate({ candidate, fullSuite }), delivered),
    ]),
  };
}

function requiresFeatureProof(workProof, candidate, delivered, commands, repairs) {
  if (commands.length || repairs.length) return true;
  return Boolean(workProof.requested && hasEarlierTree(workProof, candidate, delivered));
}

function hasEarlierTree({ attempts }, candidate, delivered) {
  return candidate.tree !== delivered.tree || attempts.some(({ tree }) => tree && tree !== delivered.tree);
}

function receiptReplays({
  browser,
  browserReplays = [],
  focusedReplays = [],
  orderedBrowserReplays = [],
  bossChecks = [],
}) {
  return [browser, ...browserReplays, ...orderedBrowserReplays, ...focusedReplays, ...bossChecks].filter(Boolean);
}

function receiptVerificationCandidate({ candidate, fullSuite }) {
  const { tested = {} } = fullSuite ?? {};
  const { verificationCommit, commit, tree } = tested;
  if (verificationCommit && receiptMatches(candidate, commit, tree)) return { commit: verificationCommit, tree };
  return candidate;
}

export function deliveryReplayCandidate(candidate, delivered) {
  if (!delivered || (delivered.tree && delivered.tree === candidate.tree)) return candidate;
  return delivered;
}

function exactFeatureChecks(root, candidate, { workProof, commands, replays }, repair) {
  const exact = replays.filter((entry) => replayCandidateMatches(entry, candidate.commit, candidate.tree));
  const matchingWork = workProof.attempts.filter((attempt) => matchesWork(root, candidate, attempt));
  return commands.map((command) => focusedCheck(root, candidate, exact, repair, command, matchingWork));
}

function featureCheck(root, candidate, replay, repair, equivalent = []) {
  const exact = exactFeatureChecks(root, candidate, replay, repair);
  const checks = equivalent.reduce(
    (checks, source) => acceptEquivalentChecks(checks, exactFeatureChecks(root, source, replay, repair)),
    exact
  );
  return { candidate, checks, ...passingBrowserCheck(checks), ...featureStatus(checks) };
}

function acceptEquivalentChecks(exact, equivalent) {
  return exact.map((check, index) =>
    check.status === 'missing' && equivalent[index].status !== 'missing' ? equivalent[index] : check
  );
}

function passingBrowserCheck(checks) {
  const browser = checks.find(({ status, replay }) => status === 'passed' && replay?.scenarios);
  if (!browser) return;
  const { scenarios, command, results, file } = browser.replay;
  return { scenarios, command, evidence: results ?? file };
}

function featureStatus(checks) {
  if (!checks.length) return { status: 'not-required' };
  const reasons = [
    replayReason(checks, 'failed', 'Failed on the delivered tree'),
    replayReason(checks, 'missing', 'Missing replay on the delivered tree'),
  ].filter(Boolean);
  return reasons.length ? { status: 'outstanding', reason: reasons.join(' ') } : { status: 'passed' };
}

function replayReason(checks, verdict, label) {
  const names = checks.filter(({ status }) => status === verdict).map(({ command }) => command.join(' '));
  if (names.length) return label + ' · ' + names.join(', ') + '.';
}

function focusedCheck(root, candidate, replays, repair, command, work) {
  if (flowBrowserCommand(command)) {
    const replay = replays.findLast((entry) => sameCommand(entry.command, command) || coveredScenarios(entry, command));
    return browserCheck(root, candidate, replay, repair, command);
  }
  const replay = replays.findLast((entry) => sameCommand(entry.command, command));
  const status = replayStatus(root, candidate, replay, command);
  return existingCommandProof({ command, status, replay }, work);
}

function existingCommandProof(check, work) {
  const { replay = check } = check;
  if (check.status !== 'missing' || replay.focusedBrowser) return check;
  return passingFocusedWork(check.command, work) ?? check;
}

function passingCommandWork(command, work) {
  const workAttempt = work.find(({ focusedTests }) => focusedTests?.some((entry) => sameCommand(entry, command)));
  if (workAttempt) return { command, status: 'passed', workAttempt };
}

function matchesWork(root, candidate, attempt) {
  return (
    receiptMatches({ commit: attempt.head, tree: attempt.tree }, candidate.commit, candidate.tree) &&
    retainedProofFile(root, attempt.file)
  );
}

function sameCommand(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function browserCheck(root, candidate, replay, repair, command) {
  const status = replayStatus(root, candidate, replay, command);
  if (status !== 'missing') return { command, status, replay };
  const retained = passingRepairReplay(root, candidate, command, repair);
  return retained ? { command, status: 'passed', replay: retained } : { command, status, replay };
}

function passingRepairReplay(root, candidate, required, repair) {
  if (!matchingRepairBrowserProof(root, repair, candidate)) return;
  const { command, scenarios } = readEvidence(root, repair.file);
  if (coversRepairCommand(command, required) && passingScenarios(scenarios)) return { ...repair, command, scenarios };
}

function coversRepairCommand(command, required) {
  return Array.isArray(command) && coversFocusedCommands(command, [required]);
}

function passingScenarios(scenarios) {
  return Array.isArray(scenarios) && scenarios.length > 0 && scenarios.every(({ passed }) => passed === true);
}

export function localDeliveryIdentity(checkout, commit) {
  if (!commit) return;
  try {
    const tree = git(checkout, 'rev-parse', '--verify', commit + '^{tree}');
    return { commit, tree };
  } catch {
    return { commit, tree: null };
  }
}

function receiptDeliveryIdentity(root, receipt, revision) {
  const delivered = readEvidence(root, receipt)?.delivered;
  if (receiptMatches(delivered, revision, delivered?.tree)) return delivered;
}

export function savedDeliveryIdentity(root, checkout, receipt, revision) {
  const local = localDeliveryIdentity(checkout, revision);
  if (local?.tree) return local;
  return receiptDeliveryIdentity(root, receipt, revision) ?? local;
}

function coveredScenarios(replay, command) {
  return replay.coverage?.find((entry) => sameCommand(entry.command, command))?.scenarios;
}

function replayStatus(root, candidate, replay, command) {
  if (!retainedProofFile(root, replay?.log)) return 'missing';
  if (flowBrowserCommand(command))
    return browserReplayStatus(readEvidence(root, replay.results), candidate, replay, command);
  return focusedReplayStatus(root, replay);
}

function focusedReplayStatus(root, replay) {
  return requiresFocusedBrowserArchive(replay) ? focusedProofStatus(root, replay) : commandExitStatus(replay);
}

function focusedProofStatus(root, replay) {
  const { status } = retainedBrowserReplay((file) => readProofAttachment(root, file), replay);
  return ['passed', 'failed'].includes(status) ? status : 'missing';
}

function browserReplayStatus(result, candidate, replay, command) {
  if (!result?.candidate) return absentBrowserResult(replay, command);
  if (!observedCandidateMatches(result.candidate, candidate.commit, candidate.tree)) return 'missing';
  return browserScenarioStatus(result.results, coveredScenarios(replay, command));
}

function absentBrowserResult(replay, command) {
  return commandExitStatus(replay) === 'failed' && sameCommand(replay.command, command) ? 'failed' : 'missing';
}

function browserScenarioStatus(scenarios = [], names = []) {
  if (!names.length) return 'missing';
  const statuses = names.map((name) => scenarios.find((scenario) => scenario.name === name)?.passed);
  if (statuses.includes(false)) return 'failed';
  if (statuses.every((passed) => passed === true)) return 'passed';
  return 'missing';
}

function commandExitStatus({ exit }) {
  if (exit === 0) return 'passed';
  return Number.isInteger(exit) ? 'failed' : 'missing';
}

function localOperationResult(root, id) {
  if (!/^[\w-]{1,120}$/.test(id)) return;
  try {
    const path = join(realpathSync(root), '.issues/factory-ui/flow-evidence', id, 'result.json');
    if ([lstatSync(path).isFile(), realpathSync(path) === path].every(Boolean)) return JSON.parse(readFileSync(path));
  } catch {
    // The executing runner may no longer have its local operation result.
  }
}

function observedDeliveryResult(root, { id, result }) {
  if (result.mergeOrigin !== 'observed-merged') return;
  const saved = localOperationResult(root, id) ?? {};
  if ([saved.mergeOrigin === 'factory-confirmed', saved.url === result.url].every(Boolean)) return saved;
}

function matchesDeliveryResult(result, { head, pr, revision, batchIssueId }) {
  const { batch = {} } = result;
  return [
    result.pr === pr,
    result.head === head,
    result.revision === revision,
    !batchIssueId || batch.issue === batchIssueId,
  ].every(Boolean);
}

function deliveryReceiptMismatch(data, { head, tree, revision }) {
  if (!receiptMatches(data.candidate, head, tree)) return 'Delivery receipt candidate commit or tree differs.';
  if (data.delivered && data.delivered.commit !== revision) return 'Delivery receipt revision differs.';
}

function checkDeliveryReceipt(root, result, expected) {
  const file = result.deliveryReceipt;
  if (!file) return { unavailable: 'The matching Merge has no linked delivery receipt.' };
  const mismatch = expected.receiptSha256 && expected.receiptSha256 !== file.sha256;
  if (mismatch) return { file, unavailable: 'The recorded delivery receipt digest differs.' };
  return checkReceiptContents(root, file, { ...expected, revision: result.revision });
}

function checkReceiptContents(root, file, expected) {
  const { status, data } = proofJson((ref) => readProofAttachment(root, ref), file);
  if (status !== 'verified' || !data) return { file, unavailable: 'Delivery receipt ' + status + '.' };
  const unavailable = deliveryReceiptMismatch(data, expected);
  return unavailable ? { file, unavailable } : { file, data };
}

export function resolveDeliveryReceipt(root, flow, expected) {
  const attempts = mergeAttempts(flow).filter(({ status, result }) => status === 'completed' && result);
  const sources = [...attempts].reverse().flatMap((attempt) => [
    { result: attempt.result, attempt },
    { result: observedDeliveryResult(root, attempt), attempt },
  ]);
  sources.push({ result: flow.merged });
  const matches = sources.filter(({ result }) => result && matchesDeliveryResult(result, expected));
  const checked = matches.map((source) => ({ ...source, ...checkDeliveryReceipt(root, source.result, expected) }));
  return (
    checked.find(({ data }) => data) ??
    checked.find(({ file }) => file) ??
    checked[0] ?? { unavailable: 'No completed Merge matches the recorded PR, head and delivery revision.' }
  );
}

export function exactDeliveryReceipt(root, flow, expected) {
  const receipt = resolveDeliveryReceipt(root, flow, expected);
  if (receipt.data) return receipt.file;
}

export function receiptBrowserReplay(root, receipt, { head, tree }) {
  const data = readEvidence(root, receipt) ?? {};
  const verification = receiptVerificationCandidate(data);
  if (!browserReplayBelongs({ candidate: { head, tree } }, [data.delivered, ...receiptBrowserSources(data)])) return;
  const commits = receiptMatches(data.candidate, head, tree) ? [head, verification.commit] : [head];
  const replays = receiptBrowserReplays(data);
  return commits
    .map((commit) => replays.findLast((replay) => exactRetainedBrowser(root, replay, commit, tree)))
    .find(Boolean);
}

function exactRetainedBrowser(root, replay, head, tree) {
  return (
    replayCandidateMatches(replay, head, tree) &&
    retainedBrowserReplay((ref) => readProofAttachment(root, ref), replay).status === 'passed'
  );
}

export function repairRoundReplay(root, { repairedRevision, round, replays = [] }, attemptId) {
  if (!repairedRevision) return;
  const { commit, tree } = repairedRevision;
  const replay = replays.findLast((entry) => exactRetainedBrowser(root, entry, commit, tree));
  if (replay) return { ...replay, repairOrigin: { ...replay.repairOrigin, attemptId, round } };
}

export function finalDeliveryReplay(root, receipt, delivered, replay) {
  return deliveryBrowserReplay((ref) => readProofAttachment(root, ref), receipt, delivered, replay);
}

export function deliveredBrowserReplay(root, data, candidate, delivered = candidate) {
  const replays = receiptBrowserReplays(data).filter((replay) => finalDeliveryReplay(root, data, delivered, replay));
  const matching = ({ commit, tree }) => replays.findLast((replay) => replayCandidateMatches(replay, commit, tree));
  return matching(delivered) ?? matching(candidate) ?? replays.at(-1);
}

export function receiptDeliveredBrowserReplay(root, receipt, candidate, delivered) {
  return deliveredBrowserReplay(root, readEvidence(root, receipt) ?? {}, candidate, delivered);
}

export function receiptBrowserCandidateGap(root, receipt, candidate, delivered) {
  const data = readEvidence(root, receipt) ?? {};
  const browser = [data.browser, ...receiptBrowserReplays(data)]
    .filter(Boolean)
    .find(({ candidate, results }) => [candidate, results].every(Boolean));
  if (!browser || receiptDeliveredBrowserReplay(root, receipt, candidate, delivered)) return;
  const expected = deliveryReplayCandidate(candidate, delivered);
  return browserCandidateGap(browser, expected, [delivered, receiptVerificationCandidate(data)]);
}

function browserCandidateGap(browser, expected, equivalent) {
  if (!expected.tree) return;
  const accepted = [expected, ...equivalent].filter((source) => source?.tree === expected.tree);
  if (accepted.some(({ commit, tree }) => replayCandidateMatches(browser, commit, tree))) return;
  return {
    reason: 'different-candidate',
    revision: expected.commit,
    tree: expected.tree,
    source: browser.results?.path,
    observed: { revision: browser.candidate.head, tree: browser.candidate.tree },
  };
}

function receiptMatches(candidate, head, tree) {
  return tree && candidate?.commit === head && candidate.tree === tree;
}

function replayCandidateMatches({ candidate = {} }, head, tree) {
  return Boolean(tree && (candidate.head ?? candidate.commit) === head && candidate.tree === tree);
}

function observedCandidateMatches(candidate, head, tree) {
  return candidate.clean !== false && candidate.revision === head && candidate.tree === tree;
}

function retainedProofFile(root, file) {
  if (!file?.sha256) return false;
  try {
    return Boolean(retainedEvidencePath(root, file.path, file.sha256));
  } catch {
    return false;
  }
}

export function createMergeRepairRecorder(folder, attemptId, log) {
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
          repairKey: error.repairKey,
          revision,
          ciRuns: error.githubRuns ?? [],
          ciFailure: error.ciFailure,
          resumedFrom: error.resumeRepair,
          skipFocusedReplay: error.skipFocusedReplay,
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
          record.interrupted = repairInterrupted(outcome);
          record.diagnosisOnly = outcome.diagnosisOnly;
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
    recordReplays(round, replays) {
      attempts.find((record) => record.round === round).replays = replays;
      for (const replay of replays) {
        for (const file of [replay.log, replay.results, ...(replay.files ?? [])].filter(Boolean))
          attachments.set(file.path, file);
      }
      save();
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
      if (!attempts.length) return [];
      return [
        { path: index, label: 'Merge repair index', sha256: digest(readFileSync(index)) },
        ...attempts.filter(({ result }) => result).map(({ result }) => ({ ...result, label: 'Merge repair result' })),
      ];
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
        originalCwd: check.cwd,
        environment: check.environment,
        timeoutMs: check.timeoutMs,
        expectedCases: check.expectedCases,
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
  if (!error.verificationFailure || error.blockerKey === 'merge-candidate-audit') return error.message;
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
