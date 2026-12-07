import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flowBrowserScenarioNames } from '../browser-scenario-policy.mjs';
import { requestData, latestCurrentAttempt, mergeAttempts } from './flow-block-data.mjs';
import { coversFocusedCommands, runFocusedBrowser } from './flow-browser-evidence.mjs';
import { flowBrowserCommand, workFocusedCommands } from './flow-focused-evidence.mjs';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { digest, git, requireThat } from './common.mjs';
import { permissionFailure } from './strategy-repair.mjs';
import { reportMetadata } from './issue-report-storage.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { readProofAttachment } from './delivery-proof-revisions.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { recoverBossProof } from './boss-recovered-proof.mjs';
import { hydrateProjectEvidence } from './stores/runtime.mjs';

function bossEvidencePath(root, file) {
  if (!file?.sha256) return;
  try {
    return retainedEvidencePath(root, file.path, file.sha256);
  } catch {
    return null;
  }
}

function evidenceJson(root, file) {
  const path = bossEvidencePath(root, file);
  try {
    if (path) return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // Unreadable evidence cannot establish coverage.
  }
}

function inheritedWork(flow) {
  const attempts = flow.blocks
    .filter(({ kind }) => kind === 'work')
    .map(latestCurrentAttempt)
    .filter((attempt) => attempt?.status === 'completed');
  return {
    requested: requestData(flow).fields?.requestedProof,
    attempts: attempts.map(({ result }) => result ?? {}),
    hostedProof: attempts.flatMap(({ id: attemptId, result }) =>
      (result?.hostedProof ?? []).map((check) => ({ check, attemptId, head: result.head, tree: result.tree }))
    ),
  };
}

function contributionWork(flow, root, entry) {
  const match = mergedDelivery(flow);
  const attempts = mergeAttempts(flow).filter(({ status }) => status === 'completed');
  const results = [...attempts.map(({ result }) => result), match].filter(Boolean);
  const identity = ({ revision, head, pr }) => [revision, head, pr];
  const matching = results.filter((result) => sameCommand(identity(result), identity(entry)));
  for (const { deliveryReceipt } of matching.toReversed()) {
    const receipt = evidenceJson(root, deliveryReceipt);
    if (receipt && contributionReceiptMatches(receipt.candidate, entry)) return retainedContributionWork(flow, receipt);
  }
  if (matching.length) return retainedContributionWork(flow);
}

function contributionReceiptMatches(candidate, entry) {
  if (!candidate) return true;
  return candidate.commit === entry.head && (!entry.tree || entry.tree === candidate.tree);
}

function retainedContributionWork(flow, receipt = {}) {
  const work = inheritedWork(flow);
  return {
    ...receipt,
    workProof: { ...work, ...receipt.workProof, requested: receipt.workProof?.requested ?? work.requested },
  };
}

export function bossContributionProof({ workProof = {}, focusedReplays = [] }) {
  const { requested: requestedProof, attempts = [] } = workProof;
  const requirements = workRequirements({
    ...workProof,
    attempts: [...attempts, { focusedTests: focusedReplays.map(({ command }) => command) }],
  });
  return { requestedProof, requirements, ...(focusedReplays.length && { focusedReplays }) };
}

export function legacyBrowserProofRequirements({ requested, attempts = [], openBrowserReplays = [] }) {
  if (typeof requested !== 'string') return [];
  const sentences = requested.split(/(?<=[.!?])\s+/);
  const historical = sentences.filter((check) =>
    /historical (?:baseline|replay)|#\d+[^.!?]*retained[^.!?]*(?:failure|replay|browser)/i.test(check)
  );
  const browser = workFocusedCommands(attempts).some(flowBrowserCommand) || openBrowserReplays.length;
  const behavior = browser
    ? []
    : sentences.filter((check) => /\bbrowser\b/i.test(check) && !historical.includes(check));
  return [
    ...historical.map((check) => ({ check, source: 'historical-browser' })),
    ...behavior.map((check) => ({ check, source: 'requested-browser' })),
  ];
}

function commandRequirement(command) {
  return { check: command.join(' '), command };
}

function workRequirements({ attempts = [], openBrowserReplays = [], hostedProof = [], requirements = [], requested }) {
  return [
    ...workFocusedCommands(attempts).map(commandRequirement),
    ...openBrowserReplays.map(({ command }) => ({
      ...commandRequirement(command),
      source: 'ordered-browser',
    })),
    ...hostedProof.map(({ check, attemptId, head, tree }) => ({
      check,
      source: 'hosted',
      attemptId,
      candidate: { commit: head, tree },
    })),
    ...requirements.map(({ status, ...requirement }) => ({ ...requirement, liveStatus: status })),
    ...legacyBrowserProofRequirements({ requested, attempts, openBrowserReplays }),
  ];
}

async function readContribution(projectStores, id) {
  try {
    return await projectStores.readIssue(id);
  } catch (error) {
    if (error.code !== 'STORE_ISSUE_MISSING') throw error;
  }
}

function contributionTitle(report, id) {
  return reportMetadata(report)?.title ?? id;
}

async function contributionSnapshot(service, id, { proof, ...entry }) {
  const { root, projectStores } = service;
  const record = await readContribution(projectStores, id);
  const child = { id, title: id, ...entry, ...proof };
  if (!record) return child;
  const { report, flow, number } = record;
  child.title = contributionTitle(report, id);
  child.number = number;
  if (!flow) return child;
  await hydrateProjectEvidence(service, id);
  const recovered = bossContributionProof(contributionWork(flow, root, entry) ?? {});
  return mergeContributionProof(child, recovered);
}

function mergeContributionProof(child, recovered) {
  return {
    ...child,
    requestedProof: recovered.requestedProof ?? child.requestedProof,
    requirements: distinctRequirements([...(child.requirements ?? []), ...recovered.requirements]),
    focusedReplays: recovered.focusedReplays ?? child.focusedReplays,
  };
}

export function bossContributionSnapshot(service, batch) {
  return Promise.all(Object.entries(batch.included).map(([id, entry]) => contributionSnapshot(service, id, entry)));
}

const sameCommand = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function matchesCandidate(observed, candidate) {
  return Boolean(candidate.tree && observed?.commit === candidate.head && observed.tree === candidate.tree);
}

function scenarioNames(scenarios) {
  if (!Array.isArray(scenarios)) return [];
  return scenarios.map(({ name }) => name);
}

function allScenariosPassed(scenarios) {
  return Array.isArray(scenarios) && scenarios.length > 0 && scenarios.every(({ passed }) => passed === true);
}

function browserIdentity({ revision, tree, clean = true }) {
  return [revision, tree, clean];
}

function validBrowserResult(observed, expected, command) {
  return (
    observed.passed === true &&
    sameCommand(observed.command, command) &&
    sameCommand(browserIdentity(observed.candidate ?? {}), expected)
  );
}

function browserRecord(root, replay) {
  const {
    command,
    exit,
    candidate: { head, tree } = {},
    log,
    results,
    files = [],
    repairOrigin,
    comparisonTarget,
    recoveredFrom,
  } = replay;
  const observed = evidenceJson(root, results) ?? {};
  return {
    kind: 'browser',
    command,
    exit,
    candidate: { commit: head, tree },
    scenarios: scenarioNames(observed.results ?? replay.scenarios),
    valid: allScenariosPassed(observed.results) && validBrowserResult(observed, [head, tree, true], command),
    repairOrigin,
    comparisonTarget,
    recoveredFrom,
    evidence: [log, results, ...files],
    requiredEvidence: [results, ...recoveredAttachments(recoveredFrom, files)],
  };
}

function validRepairResult(repair, observed) {
  return (
    !repair.qualification &&
    sameCommand(
      [observed.sourceCommit, observed.sourceTree, observed.sourceDiff, observed.sourceClean ?? true],
      [repair.sourceCommit, repair.sourceTree, '', true]
    )
  );
}

function repairRecord(root, repair) {
  const observed = evidenceJson(root, repair.file) ?? {};
  const { command = repair.command, scenarios = [], subIssueProof = [] } = observed;
  const names = scenarioNames(scenarios);
  return {
    kind: 'browser',
    repairArtifact: true,
    candidate: { commit: repair.sourceCommit, tree: repair.sourceTree },
    command,
    scenarios: names,
    exit: allScenariosPassed(scenarios) ? 0 : 1,
    valid: validRepairResult(repair, observed),
    childObservations: Array.isArray(subIssueProof) ? subIssueProof : [],
    repairOrigin: { attemptId: repair.attemptId, round: repair.round },
    comparisonTarget: repair.comparisonTarget,
    evidence: [repair.file],
  };
}

function retainedRecord(root, { evidence, requiredEvidence = [], valid, ...record }) {
  const statuses = new Map(
    [evidence[0], ...requiredEvidence, ...evidence.filter(Boolean)].map((file) => [
      file,
      readProofAttachment(root, file).status,
    ])
  );
  const evidenceGap = [...statuses.values()].find((status) => status !== 'verified');
  const files = evidence.filter((file) => statuses.get(file) === 'verified');
  return { ...record, evidence: files, evidenceGap, valid: valid && !evidenceGap };
}

function recoveredAttachments(origin, files = []) {
  if (!origin) return [];
  return [origin.timing, ...[origin.headConfirmation].filter(Boolean), ...files];
}

function proofRecords(
  root,
  { browserReplays, browser, orderedBrowserReplays = [], repairBrowserProof, bossChecks = [], focusedReplays = [] }
) {
  const replays = [...(browserReplays ?? [browser].filter(Boolean)), ...orderedBrowserReplays];
  return [
    ...replays.map((replay) => browserRecord(root, replay)),
    ...[repairBrowserProof].filter(Boolean).map((repair) => repairRecord(root, repair)),
    ...focusedReplays.map(focusedRecord),
    ...bossChecks.map((check) => ({
      ...check,
      valid: true,
      evidence: [check.log],
      requiredEvidence: recoveredAttachments(check.recoveredFrom),
    })),
  ].map((record) => retainedRecord(root, record));
}

function focusedRecord({ candidate: { head, tree } = {}, log, ...replay }) {
  return { ...replay, candidate: { commit: head, tree }, valid: true, evidence: [log] };
}

function matchingBrowserScenarios(command, { command: observed = [], scenarios = [] }) {
  const names = command
    .slice(2)
    .map((flag) => flowBrowserScenarioNames[flag])
    .filter(Boolean);
  if (!names.length) return sameCommand(observed, command);
  return coversFocusedCommands(observed, [command]) && names.every((name) => scenarios.includes(name));
}

function matchesRequirement({ command, check, source }, record, childId) {
  if (source === 'requested-browser') return matchesRequestedBrowser(record, childId, check);
  if (!command) return record.scenarios?.includes(check);
  return matchesCommand(command, record);
}

function matchesRequestedBrowser(record, childId, check) {
  return (
    record.scenarios?.includes(check) || record.childObservations?.some((entry) => coversChild(entry, childId, check))
  );
}

function matchesCommand(command, record) {
  if (flowBrowserCommand(command)) {
    if (record.kind !== 'browser') return false;
    return (record.evidenceGap && sameCommand(command, record.command)) || matchingBrowserScenarios(command, record);
  }
  return sameCommand(command, record.command);
}

function coversChild({ id, status, observation, nextAction, check }, childId, required) {
  return (
    sameCommand([id, check, status, Boolean(nextAction)], [childId, required, 'passed', false]) &&
    typeof observation === 'string' &&
    observation.trim()
  );
}

function proofResult(record) {
  if (!record) return {};
  const { candidate, command, exit, evidence, repairOrigin, comparisonTarget, recoveredFrom } = record;
  const result = {
    candidate,
    command,
    exit,
    ...(repairOrigin && { repairOrigin }),
    ...(comparisonTarget && { comparisonTarget }),
    ...(recoveredFrom && { recoveredFrom }),
  };
  return { result, evidence };
}

function requirementVerdict(requirement, records, candidate, childId) {
  const pending = recordedRequirementGap(requirement);
  if (pending) return { ...requirement, status: 'unresolved', reason: pending };
  const matching = records.filter((record) => matchesRequirement(requirement, record, childId));
  const current = matching.filter((record) => matchesVerifiedCandidate(record, candidate));
  const passed = current.findLast((record) => record.exit === 0 && record.valid);
  if (passed) return passingRequirement(requirement, passed, candidate);
  const last = current.at(-1);
  return unresolvedRequirement(requirement, last, matching, records, candidate);
}

function passingRequirement(requirement, passed, candidate) {
  const relationship = passed.candidate.commit === candidate.head ? 'exact-commit' : 'same-tree';
  return { ...requirement, status: 'satisfied', relationship, ...proofResult(passed) };
}

function unresolvedRequirement(requirement, current, matching, records, candidate) {
  const result = current ?? matching.at(-1);
  const reason = outstandingReason(current, matching, records, candidate, requirement.source);
  return {
    ...requirement,
    status: 'unresolved',
    reason,
    ...differentProofTree(result, candidate.tree),
    ...proofResult(result),
  };
}

function differentProofTree({ candidate: { tree } = {} } = {}, expected) {
  return tree && tree !== expected ? { relationship: 'different-tree' } : {};
}

const hostedGap = 'This requested check needs matching hosted evidence for the delivered candidate.';
const pendingSources = {
  'historical-browser': 'The requested historical replay has no matching retained baseline evidence.',
  hosted: hostedGap,
};

function recordedRequirementGap({ source, liveStatus, reason = hostedGap }) {
  return liveStatus ? reason : pendingSources[source];
}

function matchesVerifiedCandidate({ repairArtifact, recoveredFrom, candidate: observed }, candidate) {
  if (recoveredFrom) return recoveredFrom.head === candidate.head && observed?.tree === candidate.tree;
  const verified = { ...candidate, head: candidate.verificationCommit ?? candidate.head };
  if (repairArtifact) return matchesCandidate(observed, verified);
  return matchesCandidate(observed, candidate) || matchesCandidate(observed, verified);
}

const attachmentGaps = {
  'digest-mismatch': 'The retained evidence file hash does not match.',
  missing: 'The retained evidence file is missing.',
  unavailable: 'The retained evidence file is unavailable.',
};

function outstandingReason(current, matching, records, candidate, source) {
  if (current) return matchingFailure(current);
  if (matching.length) return 'Matching evidence belongs to a different candidate commit or tree.';
  return missingCheckReason(records, candidate, source);
}

function matchingFailure({ evidenceGap, exit }) {
  if (evidenceGap) return attachmentGaps[evidenceGap];
  return exit
    ? 'The matching check failed on the delivered candidate.'
    : 'The retained result does not verify its recorded candidate or check.';
}

function browserAttachmentGap(records, source) {
  if (source !== 'requested-browser') return;
  const gap = records.find((record) => record.kind === 'browser' && record.evidenceGap);
  if (gap) return 'The requested browser replay could not be verified. ' + attachmentGaps[gap.evidenceGap];
}

function missingCheckReason(records, candidate, source) {
  const relevant = records.filter((record) => matchesVerifiedCandidate(record, candidate));
  const gap = browserAttachmentGap(relevant, source);
  if (gap) return gap;
  const replay = relevant.some((record) => record.scenarios?.length);
  return replay
    ? 'The retained replay did not cover this requested check.'
    : 'No retained result matches this requested check on the delivered candidate.';
}

function contributionChecks(child, requirements) {
  const legacy = legacyBrowserProofRequirements({
    requested: child.requestedProof,
    attempts: [{ focusedTests: requirements.map(({ command }) => command).filter(Boolean) }],
  });
  const rows = distinctRequirements([...requirements, ...legacy]);
  if (rows.length) return rows;
  return [{ check: child.requestedProof || 'Requested feature proof' }];
}

function distinctRequirements(requirements) {
  return [...new Map(requirements.map((row) => [JSON.stringify([row.check, row.source]), row])).values()];
}

function evaluateContribution(root, { requirements = [], focusedReplays = [], ...child }, records, candidate) {
  const retained = [...focusedReplays.map((replay) => retainedRecord(root, focusedRecord(replay))), ...records];
  const evaluated = contributionChecks(child, requirements).map((check) =>
    requirementVerdict(check, retained, candidate, child.id)
  );
  const outstanding = evaluated.filter(({ status }) => status === 'unresolved').map(({ check }) => check);
  return { ...child, requirements: evaluated, outstandingProof: outstanding.join('\n') || null };
}

export function bossClosureProof(root, file, candidate, sealedContributions, recovery) {
  const current = matchingBatchReceipt(root, file, candidate);
  const receipt = recovery ? recoverBossProof(root, current, recovery.attempts, recovery) : current;
  const contributions = closureContributions(sealedContributions, receipt.bossContributions);
  const suite = batchSuite(receipt, candidate);
  const base = { kind: 'boss-batch', candidate, ...suite };
  if (!contributions) return { ...base, children: [], scopeUnavailable: true };
  const records = proofRecords(root, receipt);
  const verified = { ...candidate, verificationCommit: suite.fullSuite?.tested.verificationCommit };
  return { ...base, children: contributions.map((child) => evaluateContribution(root, child, records, verified)) };
}

function closureContributions(sealed, verified) {
  if (![sealed, verified].every(Array.isArray)) return sealed ?? verified;
  const identity = ({ id, pr, head, revision }) => JSON.stringify([id, pr, head, revision]);
  const included = new Set(verified.map(identity));
  return [sealed.length === verified.length, sealed.every((child) => included.has(identity(child)))].every(Boolean)
    ? verified
    : sealed;
}

function matchingBatchReceipt(root, file, candidate) {
  const receipt = evidenceJson(root, file);
  return matchesCandidate(receipt?.candidate, candidate) ? receipt : {};
}

export function requestedBrowserVerdicts(root, receipt, candidate, requirements) {
  if (!requirements.length) return [];
  const records = proofRecords(root, receipt);
  return requirements.map((requirement) => requirementVerdict(requirement, records, candidate));
}

function batchSuite({ fullSuite, checks = [], candidate: tested }, candidate) {
  const requiredChecks = checks
    .filter(({ isRequired }) => isRequired)
    .map(({ name, context, conclusion, state }) => ({ name: name ?? context, result: conclusion ?? state }));
  return {
    ...(matchesCandidate(fullSuite?.tested, candidate) && { fullSuite }),
    ...(requiredChecks.length && { requiredChecks, requiredChecksCandidate: tested }),
  };
}

function distinctCommands(commands) {
  return new Map(commands.map((command) => [JSON.stringify(command), command])).values();
}

function contributionCommands(contributions) {
  const requirements = contributions.flatMap(({ requirements = [] }) => requirements);
  return distinctCommands(requirements.map(({ command }) => command).filter(Boolean));
}

function requireUnchangedCandidate(checkout, head) {
  requireThat(
    git(checkout, 'rev-parse', 'HEAD') === head && !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    'A focused Boss check changed the batch candidate.'
  );
}

async function replayBossCheck(ctx, workspace, directory, candidate, command, execute) {
  mkdirSync(directory, { recursive: true });
  const record =
    command[0] === 'node' && command[1] === 'scripts/flow-browser.mjs'
      ? { browser: await runFocusedBrowser(ctx, workspace, directory, candidate, command, execute) }
      : { check: await runBossCommand(ctx, workspace, directory, candidate, command, execute) };
  requireUnchangedCandidate(workspace.checkout, candidate.head);
  return record;
}

export async function replayBossContributions(ctx, workspace, folder, candidate, contributions, execute, timing) {
  const policy = candidateBrowserTestPolicy(workspace.checkout, candidate.head);
  const records = [];
  for (const command of contributionCommands(contributions)) {
    if (!supportedCommand(command, policy)) continue;
    const directory = join(folder, 'boss-focused-' + candidate.head + '-' + records.length);
    const phase = command[1] === 'scripts/flow-browser.mjs' ? 'focused-replay' : 'focused-command';
    const replay = () => replayBossCheck(ctx, workspace, directory, candidate, command, execute);
    records.push(
      await timing.measure(phase, { revision: candidate.head, tree: candidate.tree, command }, replay, replayTiming)
    );
  }
  return records;
}

function replayTiming({ browser, check }) {
  if (browser) return { ...timedCheck(browser, [browser.log, browser.results, ...browser.files]), replay: browser };
  return timedCheck(check, [check.log]);
}

function timedCheck({ exit }, evidence) {
  return { status: exit === 0 ? 'passed' : 'failed', evidence: evidence.filter(Boolean) };
}

function supportedCommand(command, policy) {
  try {
    return normalizeFocusedTests([command], policy).length === 1;
  } catch {
    return false;
  }
}

async function runBossCommand(ctx, workspace, folder, candidate, argv, execute) {
  const [command, ...args] = argv;
  const path = join(folder, 'focused-check.log');
  const exit = await execute({
    command,
    args,
    log: path,
    cwd: workspace.checkout,
    signal: ctx.signal,
    onProgress: ctx.onProgress,
  }).then(
    () => 0,
    (error) => {
      if (ctx.signal.aborted || permissionFailure(error) || !Number.isInteger(error.exitCode)) throw error;
      return error.exitCode;
    }
  );
  const log = existsSync(path)
    ? { path, sha256: digest(readFileSync(path)), label: 'Focused Boss check output' }
    : undefined;
  return { candidate: { commit: candidate.head, tree: candidate.tree }, command: argv, exit, log };
}
