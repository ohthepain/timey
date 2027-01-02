import { localProofRequired, validFile } from './verification-plan.mjs';
import { githubNodePass, retainGithubPass } from './github-test-coverage.mjs';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flowBrowserScenarioNames } from '../browser-scenario-policy.mjs';
import { requestData, latestCurrentAttempt, mergeAttempts } from './flow-block-data.mjs';
import { browserReplayCoverage, coversFocusedCommands, runFocusedBrowser } from './flow-browser-evidence.mjs';
import {
  browserCommand,
  flowBrowserCommand,
  focusedBrowserPasses,
  focusedContext,
  replayContext,
  focusedReplayKey,
  focusedTestEvidence,
  focusedTestOutput,
  workFocusedCommands,
} from './flow-focused-evidence.mjs';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { digest, git, requireThat } from './common.mjs';
import { permissionFailure } from './strategy-repair.mjs';
import { reportMetadata } from './issue-report-storage.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { groupChildren } from './issue-group.mjs';
import {
  browserReplayBelongs,
  deliveryRepairs,
  focusedCommandReplays,
  proofJson,
  readProofAttachment,
  receiptBrowserReplays,
  receiptBrowserSources,
  retainedBrowserReplay,
} from './delivery-proof-revisions.mjs';
import { recoverBossProof } from './boss-recovered-proof.mjs';
import { observedFocusedPasses } from './flow-failed-test-replay.mjs';
import { hydrateProjectEvidence } from './stores/runtime.mjs';

function evidenceJson(root, file) {
  return proofJson((reference) => readProofAttachment(root, reference), file).data;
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
  const retained = matching
    .toReversed()
    .map((result) => matchingContributionReceipt(root, result, entry))
    .find(Boolean);
  if (matching.length) return retainedContributionWork(flow, retained);
}

function matchingContributionReceipt(root, { deliveryReceipt }, entry) {
  if (!receiptDigestMatches(entry, deliveryReceipt)) return;
  const receipt = evidenceJson(root, deliveryReceipt);
  if (receipt && contributionReceiptMatches(receipt.candidate, entry)) return { ...receipt, deliveryReceipt };
}

function receiptDigestMatches({ receiptSha256 }, file = {}) {
  return !receiptSha256 || file.sha256 === receiptSha256;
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

export function bossContributionProof({ workProof = {}, focusedReplays = [], ...receipt } = {}, scopes = []) {
  const { requested: requestedProof, attempts = [] } = workProof;
  const requirements = workRequirements({
    ...workProof,
    attempts: [{ focusedTests: focusedReplays.map(({ command }) => command) }, ...attempts],
  });
  const children = contributionChildren(workProof, scopes);
  return {
    requestedProof,
    requirements: requirements.filter(({ id }) => !id),
    children,
    ...(focusedReplays.length && { focusedReplays }),
    ...contributionBrowser(receipt),
  };
}

function contributionBrowser({ browser, browserReplays, orderedBrowserReplays, repairBrowserProof }) {
  return { browser, browserReplays, orderedBrowserReplays, repairBrowserProof };
}

function childVerdicts({ groupAttempts = [] }) {
  return new Map(groupAttempts.flatMap(scopedVerdicts));
}

function scopedVerdicts({ verdicts = [], scope = [], ...attempt }) {
  return verdicts.filter(({ id }) => scope.includes(id)).map((row) => [row.id, { ...row, ...attempt }]);
}

function contributionChildren({ children = [], requirements = [], ...work }, scopes) {
  const verdicts = childVerdicts(work);
  const ids = [...verdicts.keys(), ...requirements.map(({ id }) => id)].filter(Boolean);
  const fallback = ids.map((id) => ({ id, title: id }));
  const byId = new Map([...fallback, ...scopes, ...children].map((child) => [child.id, child]));
  return [...byId.values()].map((child) => contributionChild(child, verdicts.get(child.id), requirements));
}

function contributionChild(child, verdict = {}, live = []) {
  const { focusedTests = [] } = verdict;
  const requested = childRequest(child, verdict);
  const declared = live
    .filter(({ id }) => id === child.id)
    .map(({ status, ...row }) => ({ ...row, liveStatus: status }));
  const commands = focusedTests.map(commandRequirement);
  const checks = [...commands, ...declared];
  const requirements = checks.length ? checks : [{ check: requested, source: 'requested-browser' }];
  return {
    ...child,
    requestedProof: requested,
    verdict,
    requirements: requirements.map((row) => childCheck(row, verdict)),
  };
}

function childCheck({ evidence = [], ...row }, { attemptId, head, tree, file }) {
  return { candidate: { commit: head, tree }, attemptId, ...row, evidence: [...evidence, ...[file].filter(Boolean)] };
}

function childRequest({ requestedProof }, { nextAction, observation } = {}) {
  return requestedProof || nextAction || observation || 'Requested sub-issue proof';
}

export function legacyBrowserProofRequirements({ requested, attempts = [], openBrowserReplays = [] }) {
  if (typeof requested !== 'string') return [];
  const sentences = requested
    .split(classificationExample)
    .flatMap((instruction) => instruction.split(/(?<=[.!?])\s+/))
    .flatMap(replayInstructions)
    .map((row) => ({ ...row, prose: browserRequestProse(row.check, requested) }));
  const historical = sentences.filter(({ check }) =>
    /historical (?:baseline|replay)|#\d+[^.!?]*retained[^.!?]*(?:failure|replay|browser)/i.test(check)
  );
  const commands = [...workFocusedCommands(attempts), ...openBrowserReplays.map((row) => row.command)].filter(
    browserCommand
  );
  const links = attempts.flatMap(({ browserCoverage = [] }) => browserCoverage);
  const behavior = sentences
    .filter((row) => /\bbrowser\b/i.test(row.prose) && !historical.includes(row))
    .filter(({ check }) => !browserReportingOnly(check))
    .filter(
      ({ check, prose, attached }) =>
        !fixtureBrowserInput(requested, check, attached, prose) &&
        (links.some((link) => link.check === check) ||
          deliveryBrowserRequest(prose, attached) ||
          !coversBrowserRequest(commands, prose))
    );
  return [
    ...historical.flatMap((row) => browserRequirements(row, 'historical-browser')),
    ...behavior.flatMap((row) => browserRequirements(row, 'requested-browser')),
  ].map((row) => {
    const cases = links.filter((link) => link.check === row.check);
    return cases.length ? { ...row, cases } : row;
  });
}

const classificationExample =
  /(?:\s+(?:and|then)\s+)?\b(?:add|include|use)\s+(?:“[^”]+”|"[^"]+"|'(?:[^']|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))+'|‘(?:[^’]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}]))+’)\s+(?:to|in) (?:the )?classification (?:cases?|tests?|examples?)\b(?:\s+(?:and|then)\s+)?/iu;

const replayClaim =
  /\b(?:creates? no (?:outstanding )?browser (?:replay|obligation)|historical replay (?:requirements?|requests?)\b.*?\bremains? (?:enforced|visible)|browser (?:checks?|reruns?) requires? matching (?:delivery )?evidence)\b/i;

function replayInstructions(sentence) {
  if (!replayClaim.test(sentence)) return [{ check: sentence }];
  const clauses = sentence.split(
    /(?:\s*[,;:\p{Dash_Punctuation}]|\s+(?:and|then))\s+(?=(?:verify|confirm|ensure|assert|test|check|that|historical replay)\b)/iu
  );
  return clauses.flatMap((clause) => replayClause(clause, clauses.length > 1));
}

function replayClause(check, attached) {
  if (!attached && !/^\s*(?:[-*]|\d+[.)])?\s*(?:verify|confirm|ensure|assert|test|check)\b/i.test(check))
    return [{ check }];
  const [, ...tails] = check.split(replayClaim);
  if (!tails.length) return [{ check, attached }];
  return tails.map((tail) => ({
    attached: true,
    check: tail.replace(/^(?:[\s,:;\p{Dash_Punctuation}]|\b(?:and|then)\b)+/iu, ''),
  }));
}

function coversBrowserRequest(commands, check) {
  if (!commands.length) return false;
  const suites = check.match(scriptPath);
  if (!suites) return true;
  if (browserExecution.test(check)) return false;
  return suites.every((suite) => commands.some((command) => command.includes(suite)));
}

function browserReportingOnly(check) {
  return (
    /^\s*(?:[-*]|\d+[.)])?\s*(?:record|document|include|attach|retain|report|provide|save|list)\b/i.test(check) &&
    /\bbrowser (?:evidence|artifacts?|screenshots?|results?|traces?|logs?)\b/i.test(check) &&
    !/\b(?:run|rerun|replay|execute|exercise|verify|test(?! results)|observe|capture|restart|resume|confirm|demonstrate)\b/i.test(
      check
    )
  );
}

const browserExecution = /\b(?:run|rerun|replay|execute|exercise|verify|test|observe|capture|confirm|demonstrate)\b/i;
const dailyRetention = /\bdaily review (?:must |should )?retains?\b/i;
const browserClause = new RegExp(
  `(?:[,;:]|\\b(?:and|then))\\s+(?:\\w+\\s+)*?(?=${browserExecution.source}|${dailyRetention.source})`,
  'i'
);
const executeRetained = new RegExp(
  `${browserExecution.source}\\s+(?:it|them|both(?= on\\b)|(?:the|both) (?:retained )?(?:suites?|scripts?|checks?))\\b`,
  'i'
);
const scriptPath = /scripts\/[\w-]+(?:\.check)?\.mjs\b/g;

function browserRequirements({ check, prose }, source) {
  const scripts = [...new Set(prose.match(scriptPath))];
  if (!scripts.length || !browserExecution.test(prose)) return [{ check, source }];
  return scripts.map((script) => ({ check: scripts.length === 1 ? check : `${check} (${script})`, source, script }));
}

function browserRequestProse(check, requested) {
  const clauses = check.split(browserClause);
  const prose = clauses.filter((clause) => !dailyRetention.test(clause)).join(' ');
  const refers = executeRetained.exec(prose);
  if (!refers) return prose;
  const prior = requested.slice(0, requested.indexOf(check));
  const retained = [...prior.split(/(?<=[.!?])\s+/), ...clauses].findLast((clause) => dailyRetention.test(clause));
  const scripts = retained?.match(scriptPath) ?? [];
  const named = /\bit$/i.test(refers[0]) ? scripts.filter((script) => browserCommand(['node', script])) : scripts;
  return [prose, ...named].join(' ');
}

function fixtureBrowserInput(requested, check, attached = false, input = browserRequestProse(check, requested)) {
  const prose = input.replace(/[\w-]+(?:\.check)?\.mjs\b/g, (file) =>
    browserCommand(['node', 'scripts/' + file]) ? file : ''
  );
  if (!/\bbrowser\b/i.test(prose)) return true;
  if (/^\s*simulate (?:a |the )?(?:browser )?request to\b/i.test(prose)) return true;
  return /\bfixture\b/i.test(requested) && !deliveryBrowserRequest(check, attached);
}

function deliveryBrowserRequest(check, attached = false) {
  const execution = browserExecution.test(check);
  const delivery =
    /\b(?:delivered|deployed|final)\s+(?:candidate|commit|revision|tree|pr|host)\b|\b(?:after (?:delivery|merge|deployment)|post[- ](?:merge|delivery|deployment))\b/i.test(
      check
    );
  return (attached || execution) && delivery;
}

function commandRequirement(command) {
  return { check: command.join(' '), command };
}

function recordedCommands(attempts) {
  const bindings = new Map(attempts.flatMap(workCommandSources));
  return workFocusedCommands(attempts).map((command) => ({
    ...commandRequirement(command),
    ...bindings.get(JSON.stringify(command)),
  }));
}

function workCommandSources({ attemptId, head, tree, file, focusedTests = [] }) {
  const source = {
    ...(attemptId && { attemptId }),
    ...(head && { candidate: { commit: head, tree } }),
    ...(file && { evidence: [file] }),
  };
  return focusedTests.map((command) => [JSON.stringify(command), source]);
}

function orderedCommandRequirement({ command, candidate, attemptId, log, results }) {
  return {
    ...commandRequirement(command),
    source: 'ordered-browser',
    candidate,
    attemptId,
    evidence: [log, results].filter(Boolean),
  };
}

function workRequirements({ attempts = [], openBrowserReplays = [], hostedProof = [], requirements = [], requested }) {
  return [
    ...recordedCommands(attempts),
    ...openBrowserReplays.map(orderedCommandRequirement),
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

async function contributionSnapshot(service, id, { proof, ...entry }, frozen) {
  const record = await readContribution(service.projectStores, id);
  const child = { id, title: id, ...entry, ...proof };
  if (!record) return child;
  if (frozen)
    return {
      ...child,
      title: contributionTitle(record.report, id),
      number: record.number,
      deliveryReceipt: contributionFile(child.deliveryReceipt, id),
    };
  return hydrateContribution(service, child, record, entry);
}

async function hydrateContribution(service, child, { report, flow, number }, entry) {
  child.title = contributionTitle(report, child.id);
  child.number = number;
  if (!flow) return child;
  await hydrateProjectEvidence(service, child.id);
  const work = contributionWork(flow, service.root, entry);
  return restoreContributionProof(child, report, work);
}

function restoreContributionProof(child, report, { deliveryReceipt, ...work } = {}) {
  const scopes = groupChildren(reportMetadata(report) ?? {}).map(({ id, title, requestedProof }) => ({
    id,
    title,
    requestedProof,
  }));
  return mergeContributionProof(child, bossContributionProof(work, scopes), deliveryReceipt);
}

function mergeContributionProof(
  child,
  { children, requirements, ...recovered },
  deliveryReceipt = child.deliveryReceipt
) {
  return {
    ...child,
    ...Object.fromEntries(Object.entries(recovered).filter(([, value]) => value)),
    deliveryReceipt: contributionFile(deliveryReceipt, child.id),
    children: mergeChildProof(child.children, children),
    requirements: distinctRequirements([...(child.requirements ?? []), ...requirements]),
  };
}

function mergeChildProof(prior = [], current = []) {
  const rows = new Map(prior.map((row) => [row.id, row]));
  for (const row of current) {
    const earlier = rows.get(row.id);
    rows.set(row.id, {
      ...earlier,
      ...row,
      requirements: distinctRequirements([...row.requirements, ...(earlier?.requirements ?? [])]),
    });
  }
  return [...rows.values()];
}

function contributionFile(file, issueId) {
  if (file && issueId) return { issueId, ...file };
  return file;
}

export function bossContributionSnapshot(service, batch) {
  return Promise.all(
    Object.entries(batch.included).map(([id, entry]) => contributionSnapshot(service, id, entry, batch.sealedMembers))
  );
}

const sameCommand = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function matchesCandidate(observed, candidate) {
  return Boolean(candidate.tree && observed?.commit === candidate.head && observed.tree === candidate.tree);
}

function scenarioNames(scenarios) {
  if (!Array.isArray(scenarios)) return [];
  return scenarios.map(({ name }) => name);
}

function browserRecord(root, replay) {
  const { repairOrigin, comparisonTarget, recoveredFrom, coverage } = replay;
  const { command, expected, scenarios, environment, status, evidence } = retainedBrowserReplay(
    (file) => readProofAttachment(root, file),
    replay
  );
  return {
    kind: 'browser',
    log: replay.log,
    command,
    exit: replay.exit ?? Number(status === 'failed'),
    candidate: expected,
    scenarios: scenarioNames(scenarios),
    scenarioResults: scenarios,
    environment,
    valid: status === 'passed',
    evidenceGap: Object.hasOwn(attachmentGaps, status) ? status : undefined,
    repairOrigin,
    comparisonTarget,
    recoveredFrom,
    coverage,
    evidence,
  };
}

function repairRecord(root, repair) {
  const observed = evidenceJson(root, repair.file) ?? {};
  const { subIssueProof = [] } = observed;
  const repairOrigin = { attemptId: repair.attemptId, round: repair.round };
  return {
    ...browserRecord(root, { ...repair, repairOrigin }),
    repairArtifact: true,
    childObservations: Array.isArray(subIssueProof) ? subIssueProof : [],
  };
}

function retainedRecord(root, { evidence, requiredEvidence = [], valid, ...record }) {
  const filesToCheck = new Set([evidence[0], ...requiredEvidence, ...evidence.filter(Boolean)]);
  const { statuses, passes } = verifyAttachments(root, filesToCheck, record);
  const evidenceGap = record.evidenceGap ?? [...statuses.values()].find((status) => status !== 'verified');
  const files = evidence.filter((file) => statuses.get(file) === 'verified');
  return { ...record, passes, evidence: files, evidenceGap, valid: valid && !evidenceGap };
}

function verifyAttachments(root, filesToCheck, record) {
  const statuses = new Map();
  let passes = new Set();
  for (const file of filesToCheck) {
    const { status, bytes } = readProofAttachment(root, file);
    statuses.set(file, status);
    if (file === record.log) passes = focusedBrowserPasses(record, bytes);
  }
  return { statuses, passes };
}

function recoveredAttachments(origin, files = []) {
  if (!origin) return [];
  return [origin.timing, ...[origin.headConfirmation].filter(Boolean), ...files];
}

function proofRecords(root, receipt, issueId, repairs = receipt.featureProof?.repairs ?? []) {
  const { repairBrowserProof, bossChecks = [], focusedReplays = [] } = receipt;
  const browsers = receiptBrowserReplays({ ...receipt, featureProof: { repairs } });
  const commands = focusedCommandReplays(repairs, [...focusedReplays, ...bossChecks]);
  return [
    ...browsers.map((replay) => browserRecord(root, replay)),
    ...[repairBrowserProof].filter(Boolean).map((repair) => repairRecord(root, repair)),
    ...commands.map(focusedRecord),
  ].map((record) => {
    const retained = retainedRecord(root, record);
    return { ...retained, evidence: retained.evidence.map((file) => contributionFile(file, issueId)) };
  });
}

function focusedRecord(replay) {
  const { candidate: { head, commit = head, tree } = {}, log, files = [] } = replay;
  return {
    ...replay,
    candidate: { commit, tree },
    valid: true,
    evidence: [log ?? {}, ...files],
    requiredEvidence: recoveredAttachments(replay.recoveredFrom),
  };
}

function matchingBrowserScenarios(command, { command: observed = [], scenarios = [], coverage, exit }) {
  if (coverage) return coveredBrowserScenarios(command, { observed, scenarios, coverage, exit });
  const names = command
    .slice(2)
    .map((flag) => flowBrowserScenarioNames[flag])
    .filter(Boolean);
  if (!names.length) return sameCommand(observed, command);
  return coversFocusedCommands(observed, [command]) && names.every((name) => scenarios.includes(name));
}

function coveredBrowserScenarios(command, { observed, scenarios, coverage, exit }) {
  const mapped = coverage.find((entry) => sameCommand(entry.command, command));
  if (mapped?.scenarios.length) return mapped.scenarios.every((name) => scenarios.includes(name));
  return Boolean(exit) && sameCommand(observed, command);
}

function matchesRequirement(requirement, record, childId) {
  const { command, check, source } = requirement;
  if (source === 'requested-browser' || source === 'historical-browser')
    return matchesRequestedBrowser(record, childId, requirement);
  if (!command) return record.scenarios?.includes(check);
  return matchesCommand(command, record);
}

function matchesFocusedCase({ command, passes }, { script, cases = [] }) {
  if (!passes.size) return false;
  if (!cases.length) return sameCommand(command, ['node', '--test', script]);
  return cases.some(
    (link) => sameCommand(link.command, command) && (!script || command.includes(script)) && passes.has(link.test)
  );
}

function matchesRequestedBrowser(record, childId, requirement) {
  const { check } = requirement;
  if (matchesFocusedCase(record, requirement)) return true;
  return (
    record.scenarios?.includes(check) || record.childObservations?.some((entry) => coversChild(entry, childId, check))
  );
}

function matchesCommand(command, record) {
  if (!flowBrowserCommand(command)) return sameCommand(command, record.command);
  if (record.kind !== 'browser') return false;
  return matchesBrowserCommand(command, record);
}

function matchesBrowserCommand(command, record) {
  if (record.evidenceGap && sameCommand(command, record.command)) return true;
  return matchingBrowserScenarios(command, record);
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
  const {
    candidate,
    command,
    exit,
    evidence,
    repairOrigin,
    comparisonTarget,
    recoveredFrom,
    scenarioResults: scenarios,
    environment,
  } = record;
  const metadata = { repairOrigin, comparisonTarget, recoveredFrom, scenarios, environment };
  const retained = Object.fromEntries(Object.entries(metadata).filter(([, value]) => value));
  return { result: { candidate, command, exit, ...retained, evidence }, evidence };
}

function requirementVerdict(requirement, records, candidate, childId) {
  if (requirement.source === 'historical-browser') return historicalVerdict(requirement, records, candidate, childId);
  const pending = recordedRequirementGap(requirement);
  if (pending) return { ...requirement, status: 'unresolved', reason: pending };
  const matching = records.filter((record) => matchesRequirement(requirement, record, childId));
  const current = matching.filter((record) => eligibleProof(record, candidate, requirement));
  const passed = current.findLast((record) => record.exit === 0 && record.valid);
  if (passed) return passingRequirement(requirement, passed, candidate);
  const last = current.at(-1);
  return unresolvedRequirement(requirement, last, matching, records, candidate);
}

function historicalVerdict(requirement, records, candidate, childId) {
  const head = candidate.comparisonTarget;
  const missing = { ...requirement, status: 'unresolved', reason: pendingSources['historical-browser'] };
  if (!head || [candidate.head, candidate.verificationCommit, candidate.deliveredCommit].includes(head)) return missing;
  const baseline = records
    .filter(({ candidate: source = {} }) => source.commit === head && source.tree)
    .findLast((record) => record.valid && record.exit === 0 && matchesRequirement(requirement, record, childId));
  return baseline ? passingRequirement(requirement, baseline, { head }) : missing;
}

function eligibleProof(record, candidate, requirement) {
  if (record.contributionOnly && candidate.deliveredReplayOnly) return false;
  const focused = requirement.source === 'requested-browser' && matchesFocusedCase(record, requirement);
  return matchesVerifiedCandidate(record, candidate, focused);
}

function passingRequirement(requirement, passed, candidate) {
  const relationship = passed.candidate.commit === candidate.head ? 'exact-commit' : 'same-tree';
  return { ...requirement, status: 'satisfied', relationship, ...requirementResult(requirement, passed) };
}

function unresolvedRequirement(requirement, current, matching, records, candidate) {
  const result = current ?? matching.at(-1);
  const reason = outstandingReason(current, matching, records, candidate, requirement.source);
  return {
    ...requirement,
    status: 'unresolved',
    reason,
    ...differentProofTree(result, candidate.tree),
    ...requirementResult(requirement, result),
  };
}

function requirementResult(requirement, record) {
  const result = proofResult(record);
  const evidence = [...(requirement.evidence ?? []), ...(result.evidence ?? [])];
  return { ...result, evidence: [...new Map(evidence.map((file) => [file.sha256, file])).values()] };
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

function matchesVerifiedCandidate(record, candidate, focused = false) {
  const { repairArtifact, recoveredFrom, candidate: observed } = record;
  if (recoveredFrom) return matchesRecoveredProof(record, candidate);
  const verified = { ...candidate, head: candidate.verificationCommit ?? candidate.head };
  return [
    matchesCandidate(observed, verified),
    matchesBatchBrowser(record, candidate, focused),
    !repairArtifact && matchesCandidate(observed, candidate),
  ].some(Boolean);
}

function matchesRecoveredProof(record, candidate) {
  const source = { commit: record.recoveredFrom.head, tree: record.candidate?.tree };
  return [matchesCandidate(source, candidate), matchesBatchBrowser({ ...record, candidate: source }, candidate)].some(
    Boolean
  );
}

function matchesBatchBrowser(record, { tree, browserSources = [] }, focused = false) {
  return [
    focused || record.kind === 'browser',
    !record.repairArtifact,
    record.candidate?.tree === tree,
    browserReplayBelongs(record, browserSources),
  ].every(Boolean);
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
  const focusedTests = requirements.map(({ command }) => command).filter(Boolean);
  const legacy = legacyBrowserProofRequirements({
    requested: child.requestedProof,
    attempts: [{ focusedTests }],
  });
  const sentences = new Set(child.requestedProof?.split(/(?<=[.!?])\s+/));
  const covered = focusedTests.filter(browserCommand);
  const retained = requirements.filter(({ check, source, command, cases }) => {
    if ([source !== 'requested-browser', command, cases, !sentences.has(check)].some(Boolean)) return true;
    return !fixtureBrowserInput(child.requestedProof, check) && !coversBrowserRequest(covered, check);
  });
  const rows = distinctRequirements([
    ...retained,
    ...legacy.filter((row) => !retained.some((saved) => saved.cases && saved.check === row.check)),
  ]);
  if (!rows.length && child.requestedProof) return [{ check: child.requestedProof }];
  return rows;
}

function distinctRequirements(requirements) {
  return [...new Map(requirements.map((row) => [JSON.stringify([row.check, row.source]), row])).values()];
}

function evaluateContribution(root, child, records, candidate) {
  const { children = [], requirements = [], ...entry } = child;
  const scoped = proofRecords(root, entry, child.id);
  const earlier = scoped.map((record) => ({ ...record, contributionOnly: true }));
  const evaluated = evaluateRequirements(
    root,
    entry,
    contributionChecks(child, requirements),
    [...earlier, ...records],
    candidate,
    child.id
  );
  return {
    ...evaluated,
    ...(children.length && {
      children: children.map((row) =>
        evaluateRequirements(root, row, row.requirements, [...earlier, ...records], candidate, child.id)
      ),
    }),
  };
}

function verifyRequirementEvidence(root, { evidence = [], ...requirement }, issueId) {
  const verified = evidence.filter((file) => readProofAttachment(root, file).status === 'verified');
  return { ...requirement, evidence: verified.map((file) => contributionFile(file, issueId)) };
}

function evaluateRequirements(root, child, requirements, records, candidate, owner) {
  const checked = requirements.map((check) =>
    requirementVerdict(verifyRequirementEvidence(root, check, owner), records, candidate, child.id)
  );
  const outstanding = checked.filter(({ status }) => status === 'unresolved').map(({ check }) => check);
  return { ...child, requirements: checked, outstandingProof: outstanding.join('\n') || null };
}

export function bossClosureProof(
  root,
  file,
  candidate,
  sealedContributions,
  recovery,
  { delivered, repairs, issueId } = {}
) {
  const receipt = batchProofReceipt(root, file, candidate, recovery);
  const contributions = batchProofContributions(sealedContributions, receipt);
  const suite = batchSuite(receipt, candidate);
  const base = {
    kind: 'boss-batch',
    candidate,
    delivered: delivered ?? receipt.delivered,
    deliveryReceipt: file,
    repairs,
    issueId,
    ...suite,
  };
  if (!contributions?.length) return { ...base, children: [], scopeUnavailable: true };
  const scope = batchProofTarget(candidate, base.delivered, suite.fullSuite);
  const target = batchBrowserCandidate(scope, receipt, base.delivered, repairs);
  const records = proofRecords(root, receipt, issueId, deliveryRepairs(receipt, repairs));
  return { ...base, children: contributions.map((child) => evaluateContribution(root, child, records, target)) };
}

function batchProofReceipt(root, file, candidate, recovery) {
  const current = matchingBatchReceipt(root, file, candidate);
  return recovery ? recoverBossProof(root, current, recovery.attempts, recovery) : current;
}

function batchProofTarget(candidate, delivered, fullSuite) {
  if (delivered?.tree && delivered.tree !== candidate.tree)
    return { head: delivered.commit, tree: delivered.tree, deliveredReplayOnly: true };
  return { ...candidate, verificationCommit: fullSuite?.tested.verificationCommit };
}

export function bossContributionClosureProof(root, child, receipt, candidate, batchIssueId) {
  const target = batchBrowserCandidate(candidate, receipt, { commit: candidate.head, tree: candidate.tree });
  return evaluateContribution(root, child, proofRecords(root, receipt, batchIssueId), target);
}

function batchBrowserCandidate(candidate, receipt, delivered, repairs = []) {
  return {
    ...candidate,
    comparisonTarget: receipt.comparisonTarget,
    deliveredCommit: delivered?.commit,
    browserSources: [...receiptBrowserSources(receipt), delivered, ...repairs.map((repair) => repair.candidate)],
  };
}

function batchProofContributions(sealed, { bossContributions: verified }) {
  if (!sealed?.length) return verified;
  return contributionIdentities(sealed) === contributionIdentities(verified) ? verified : sealed;
}

function contributionIdentities(contributions) {
  if (!Array.isArray(contributions)) return;
  return contributions
    .map(({ id, pr, head, revision }) => JSON.stringify([id, pr, head, revision]))
    .sort()
    .join('\n');
}

function matchingBatchReceipt(root, file, candidate) {
  const receipt = evidenceJson(root, file);
  return matchesCandidate(receipt?.candidate, candidate) ? receipt : {};
}

export function requestedBrowserVerdicts(root, receipt, candidate, requirements, repairs) {
  if (!requirements.length) return [];
  const records = proofRecords(root, receipt, undefined, repairs);
  const target = batchBrowserCandidate(candidate, receipt, receipt.delivered);
  return requirements.map((requirement) => requirementVerdict(requirement, records, target));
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
  const requirements = contributions.flatMap(({ requirements = [], children = [] }) => [
    ...requirements,
    ...children.flatMap((child) => child.requirements),
  ]);
  return distinctCommands(requirements.map(({ command }) => command).filter(Boolean));
}

function requireUnchangedCandidate(checkout, head) {
  requireThat(
    git(checkout, 'rev-parse', 'HEAD') === head && !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    'A focused Boss check changed the batch candidate.'
  );
}

function replayOrigin(repair) {
  return repair && { repairAttemptId: repair.repairAttemptId, repairOrigin: repair.repairOrigin };
}

async function replayBossCheck(
  ctx,
  workspace,
  directory,
  candidate,
  command,
  execute,
  { policy, repair, requireTests, githubCoverage, target }
) {
  mkdirSync(directory, { recursive: true });
  const pass = githubNodePass(
    githubCoverage,
    { ...candidate, target },
    { command },
    localProofRequired(repair, requireTests, githubCoverage?.source.verified)
  );
  if (pass) {
    const log = retainGithubPass(ctx, join(directory, 'github.json'), pass);
    return {
      check: {
        candidate: { commit: candidate.head, tree: candidate.tree },
        command,
        exit: 0,
        log,
        files: [],
        github: pass,
        ...replayOrigin(repair),
      },
    };
  }
  const local = verifiedFocusedCheck(ctx, workspace, { ...candidate, target }, command, requireTests, repair);
  if (local) return local;
  return runLocalBossCheck(ctx, workspace, directory, candidate, command, execute, { policy, repair, requireTests });
}
function verifiedFocusedCheck(ctx, workspace, candidate, command, requireTests, repair) {
  if (localProofRequired(repair, requireTests)) return;
  const saved = workspace.verificationPlan?.local(
    { command },
    focusedReplayKey({ command }),
    candidate,
    replayContext(ctx, workspace.checkout)
  );
  if (!saved) return;
  return {
    check: {
      ...saved,
      candidate: { commit: candidate.head, tree: candidate.tree },
      files: [saved.record, ...saved.files],
    },
  };
}

async function runLocalBossCheck(
  ctx,
  workspace,
  directory,
  candidate,
  command,
  execute,
  { policy, repair, requireTests }
) {
  const origin = replayOrigin(repair);
  const record = flowBrowserCommand(command)
    ? { browser: await runFocusedBrowser(ctx, workspace, directory, candidate, command, execute) }
    : { check: await runBossCommand(ctx, workspace, directory, candidate, command, execute, requireTests) };
  if (record.browser) {
    record.browser.coverage = browserReplayCoverage(record.browser, [command], policy);
    Object.assign(record.browser, origin);
  } else Object.assign(record.check, origin);
  requireUnchangedCandidate(workspace.checkout, candidate.head);
  return record;
}

const untimedBossReplay = { measure: (_phase, _identity, replay) => replay() };

function preparedContribution(workspace, command, candidate, target) {
  const saved = workspace.preparedMembers?.get(JSON.stringify(command));
  if (!saved) return;
  const { check } = saved;
  if (
    [
      JSON.stringify(check.command) === JSON.stringify(command),
      check.candidate.commit === candidate.head,
      check.candidate.tree === candidate.tree,
      saved.target === target,
      check.exit === 0,
      [check.log, ...check.files].every(validFile),
    ].every(Boolean)
  )
    return { check };
}

export async function replayBossContributions(
  ctx,
  workspace,
  folder,
  candidate,
  contributions,
  execute,
  timing = untimedBossReplay,
  { repair, target, onReplay, githubCoverage } = {}
) {
  const policy = candidateBrowserTestPolicy(workspace.checkout, candidate.head);
  const identity = {
    ...bossReplayIdentity(candidate, target, repair),
    environment: focusedContext(workspace.checkout),
  };
  const commands = contributionCommands(contributions).filter((command) => supportedCommand(command, policy));
  const run = async ({ command, index }) => {
    const prepared = preparedContribution(workspace, command, candidate, target);
    if (prepared) return prepared;
    const directory = join(folder, 'boss-focused-' + candidate.head + '-' + index);
    const phase = command[1] === 'scripts/flow-browser.mjs' ? 'focused-replay' : 'focused-command';
    const replay = () =>
      replayBossCheck(ctx, workspace, directory, candidate, command, execute, {
        policy,
        repair,
        githubCoverage,
        target,
        requireTests: timing === untimedBossReplay,
      });
    const record = await timing.measure(phase, { ...identity, command }, replay, replayTiming);
    return record;
  };
  return scheduleContributions(ctx, workspace, commands, run, onReplay);
}

function scheduleContributions(ctx, workspace, commands, run, onReplay) {
  const { localOnly = Boolean } = workspace;
  const items = Array.from(commands, (command, index) => ({ command, index })).filter(localOnly);
  if ([workspace.verificationPlan, !onReplay].every(Boolean))
    return workspace.verificationPlan.run(
      items,
      workspace.scheduleSignal ?? ctx.signal,
      run,
      undefined,
      workspace.localOnly ? { width: 1 } : undefined
    );
  return replayInOrder(items, run, onReplay);
}

async function replayInOrder(items, run, onReplay) {
  const records = [];
  for (const [i, item] of items.entries()) {
    const record = await run(item, i);
    onReplay?.(record);
    records.push(record);
  }
  return records;
}

function bossReplayIdentity({ head, tree }, target, repair) {
  return { revision: head, tree, target, repairAttemptId: repair?.repairAttemptId };
}

function replayTiming({ browser, check }) {
  if (browser) return { ...timedCheck(browser, [browser.log, browser.results, ...browser.files]), replay: browser };
  return { ...timedCheck(check, [check.log, ...check.files]), replay: check };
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

function deliveredTestArgs(requireTests, [tool, subcommand, ...args]) {
  if (!requireTests || tool !== 'node' || subcommand !== '--test') return;
  return [subcommand, '--test-reporter=spec', ...args.filter((arg) => !arg.startsWith('--test-reporter'))];
}

async function runBossCommand(ctx, workspace, folder, candidate, argv, execute, requireTests) {
  const [command, ...args] = argv;
  const testArgs = deliveredTestArgs(requireTests, argv);
  const path = join(folder, 'focused-check.log');
  const output = join(folder, 'files');
  const exit = await execute({
    command,
    args: testArgs ?? args,
    log: path,
    cwd: workspace.checkout,
    signal: ctx.signal,
    onProgress: ctx.onProgress,
    ...(args[0] === '--test' && { environment: focusedTestOutput(output) }),
  }).then(
    (stdout) => (testArgs && ![...observedFocusedPasses(stdout)].some((name) => !args.includes(name)) ? 1 : 0),
    (error) => {
      if (ctx.signal.aborted || permissionFailure(error) || !Number.isInteger(error.exitCode)) throw error;
      return error.exitCode;
    }
  );
  return {
    candidate: { commit: candidate.head, tree: candidate.tree },
    command: argv,
    ...(testArgs && { runnerCommand: [command, ...testArgs] }),
    exit,
    ...focusedBossCheckEvidence(path, output),
  };
}

function focusedBossCheckEvidence(path, output) {
  const log = existsSync(path)
    ? { path, sha256: digest(readFileSync(path)), label: 'Focused Boss check output' }
    : undefined;
  return {
    log,
    ...focusedTestEvidence(output),
  };
}
