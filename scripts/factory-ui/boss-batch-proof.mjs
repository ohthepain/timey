import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flowBrowserScenarioNames } from '../browser-scenario-policy.mjs';
import { requestData, latestCurrentAttempt } from './flow-block-data.mjs';
import { coversFocusedCommands, runFocusedBrowser } from './flow-browser-evidence.mjs';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { digest, git, requireThat } from './common.mjs';
import { permissionFailure } from './strategy-repair.mjs';
import { reportMetadata } from './issue-report-storage.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { hydrateProjectEvidence } from './stores/runtime.mjs';

function bossEvidencePath(root, file) {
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
  return {
    requested: requestData(flow).fields?.requestedProof,
    attempts: flow.blocks
      .filter(({ kind }) => kind === 'work')
      .map(latestCurrentAttempt)
      .filter((attempt) => attempt?.status === 'completed')
      .map(({ result }) => result),
  };
}

function contributionWork(flow, root, entry) {
  const match = mergedDelivery(flow);
  if (!match) return {};
  const identity = ({ revision, head, pr }) => [revision, head, pr];
  if (!sameCommand(identity(match), identity(entry))) return {};
  return retainedWork(root, match.deliveryReceipt, flow);
}

function retainedWork(root, receipt, flow) {
  return evidenceJson(root, receipt)?.workProof ?? inheritedWork(flow);
}

function workRequirements({ attempts = [] }) {
  const commands = distinctCommands(attempts.flatMap((attempt) => attempt?.focusedTests ?? []));
  return [...commands].map((command) => ({ check: command.join(' '), command }));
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

async function contributionSnapshot(service, id, entry) {
  const { root, projectStores } = service;
  const record = await readContribution(projectStores, id);
  const child = { id, title: id, ...entry };
  if (!record) return child;
  const { report, flow, number } = record;
  child.title = contributionTitle(report, id);
  child.number = number;
  if (!flow) return child;
  await hydrateProjectEvidence(service, id);
  const work = contributionWork(flow, root, entry);
  return { ...child, requestedProof: work.requested, requirements: workRequirements(work) };
}

export function bossContributionSnapshot(service, batch) {
  return Promise.all(Object.entries(batch.included).map(([id, entry]) => contributionSnapshot(service, id, entry)));
}

const sameCommand = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function matchesCandidate(observed, candidate) {
  return Boolean(candidate.tree && observed?.commit === candidate.head && observed.tree === candidate.tree);
}

function passedScenarios(scenarios) {
  if (!Array.isArray(scenarios)) return [];
  return scenarios.filter(({ passed }) => passed === true).map(({ name }) => name);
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

function browserRecord(root, { command, exit, candidate: { head, tree } = {}, log, results, files = [] }) {
  const observed = evidenceJson(root, results) ?? {};
  return {
    command,
    exit,
    candidate: { commit: head, tree },
    scenarios: passedScenarios(observed.results),
    valid: allScenariosPassed(observed.results) && validBrowserResult(observed, [head, tree, true], command),
    evidence: [log, results, ...files],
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
  const { command = repair.command, scenarios = [] } = observed;
  const names = passedScenarios(scenarios);
  return {
    candidate: { commit: repair.sourceCommit, tree: repair.sourceTree },
    command,
    scenarios: names,
    exit: allScenariosPassed(scenarios) ? 0 : 1,
    valid: validRepairResult(repair, observed),
    evidence: [repair.file],
  };
}

function retainedRecord(root, { evidence, valid, ...record }) {
  const files = evidence.filter((file) => bossEvidencePath(root, file));
  return { ...record, evidence: files, valid: valid && files.includes(evidence[0]) };
}

function proofRecords(root, { browserReplays, browser, repairBrowserProof, bossChecks = [] }) {
  const replays = browserReplays ?? [browser].filter(Boolean);
  return [
    ...replays.map((replay) => browserRecord(root, replay)),
    ...[repairBrowserProof].filter(Boolean).map((repair) => repairRecord(root, repair)),
    ...bossChecks.map((check) => ({ ...check, valid: true, evidence: [check.log] })),
  ].map((record) => retainedRecord(root, record));
}

function matchingBrowserScenarios(command, { command: observed = [], scenarios = [] }) {
  if (!coversFocusedCommands(observed, [command])) return false;
  const names = command
    .slice(2)
    .map((flag) => flowBrowserScenarioNames[flag])
    .filter(Boolean);
  return names.length > 0 && names.every((name) => scenarios.includes(name));
}

function matchesRequirement({ command, check }, record) {
  if (!command) return record.scenarios?.includes(check);
  return sameCommand(command, record.command) || matchingBrowserScenarios(command, record);
}

function proofResult(record) {
  if (!record) return {};
  const { candidate, command, exit, evidence } = record;
  return { result: { candidate, command, exit }, evidence };
}

function requirementVerdict(requirement, records, candidate) {
  const matching = records.filter((record) => matchesRequirement(requirement, record));
  const current = matching.filter((record) => matchesVerifiedCandidate(record.candidate, candidate));
  const passed = current.findLast((record) => record.exit === 0 && record.valid);
  if (passed) return { ...requirement, status: 'satisfied', ...proofResult(passed) };
  const last = current.at(-1);
  const reason = outstandingReason(last, matching, records, candidate);
  return { ...requirement, status: 'unresolved', reason, ...proofResult(last ?? matching.at(-1)) };
}

function matchesVerifiedCandidate(observed, candidate) {
  return (
    matchesCandidate(observed, candidate) ||
    (candidate.verificationCommit && matchesCandidate(observed, { ...candidate, head: candidate.verificationCommit }))
  );
}

function outstandingReason(current, matching, records, candidate) {
  if (current)
    return current.exit
      ? 'The matching check failed on the delivered candidate.'
      : 'The matching result has no valid retained evidence.';
  if (matching.length) return 'Matching evidence belongs to a different candidate commit or tree.';
  return missingCheckReason(records, candidate);
}

function missingCheckReason(records, candidate) {
  const replay = records.some(
    ({ scenarios = [], candidate: identity }) => scenarios.length && matchesCandidate(identity, candidate)
  );
  return replay
    ? 'The retained replay did not cover this requested check.'
    : 'No retained result matches this requested check on the delivered candidate.';
}

function contributionChecks(child, requirements) {
  if (requirements.length) return requirements;
  return [{ check: child.requestedProof || 'Requested feature proof' }];
}

function evaluateContribution({ requirements = [], ...child }, records, candidate) {
  const evaluated = contributionChecks(child, requirements).map((check) =>
    requirementVerdict(check, records, candidate)
  );
  const outstanding = evaluated.filter(({ status }) => status === 'unresolved').map(({ check }) => check);
  return { ...child, requirements: evaluated, outstandingProof: outstanding.join('\n') || null };
}

export function bossClosureProof(root, file, candidate, sealedContributions) {
  const receipt = matchingBatchReceipt(root, file, candidate);
  const contributions = sealedContributions ?? receipt.bossContributions;
  const suite = batchSuite(receipt, candidate);
  const base = { kind: 'boss-batch', candidate, ...suite };
  if (!contributions) return { ...base, children: [], scopeUnavailable: true };
  const records = proofRecords(root, receipt);
  const verified = { ...candidate, verificationCommit: suite.fullSuite?.tested.verificationCommit };
  return { ...base, children: contributions.map((child) => evaluateContribution(child, records, verified)) };
}

function matchingBatchReceipt(root, file, candidate) {
  const receipt = evidenceJson(root, file);
  return matchesCandidate(receipt?.candidate, candidate) ? receipt : {};
}

function batchSuite({ fullSuite, checks = [] }, candidate) {
  const requiredChecks = checks
    .filter(({ isRequired }) => isRequired)
    .map(({ name, context, conclusion, state }) => ({ name: name ?? context, result: conclusion ?? state }));
  return {
    ...(matchesCandidate(fullSuite?.tested, candidate) && { fullSuite }),
    ...(requiredChecks.length && { requiredChecks }),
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
  const replay = browser ?? check;
  const evidence = [replay.log, browser?.results].filter(Boolean);
  return { status: replay.exit === 0 ? 'passed' : 'failed', evidence };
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
