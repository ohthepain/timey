import { readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { digest } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';

function proofRevision({ commit, head, revision, tree } = {}) {
  const identity = commit ?? head ?? revision;
  if (identity) return { commit: identity, tree };
}

function relationship({ commit, tree } = {}, target = {}) {
  if (!tree || !target.tree) return 'unavailable';
  if (tree !== target.tree) return 'different-tree';
  return ['same-tree', 'exact-commit'][Number(commit === target.commit)];
}

export function readProofAttachment(root, file = {}) {
  if (!file.sha256) return { status: 'missing' };
  try {
    const bytes = readFileSync(retainedEvidencePath(root, file.path, file.sha256));
    return digest(bytes) === file.sha256 ? { status: 'verified', bytes } : { status: 'digest-mismatch' };
  } catch {
    return originalAttachmentStatus(root, file);
  }
}

function originalAttachmentStatus(root, { path, sha256 }) {
  try {
    const actual = realpathSync(path);
    if (!actual.startsWith(realpathSync(join(root, '.issues')) + sep)) return { status: 'unavailable' };
    return { status: digest(readFileSync(actual)) === sha256 ? 'unavailable' : 'digest-mismatch' };
  } catch {
    return { status: 'missing' };
  }
}

export function proofJson(read, file) {
  const attachment = read(file);
  if (!attachment.bytes) return attachment;
  try {
    return { status: attachment.status, data: JSON.parse(attachment.bytes) };
  } catch {
    return { status: 'invalid-results' };
  }
}

function browserSource({ candidate, sourceCommit, sourceTree } = {}) {
  return proofRevision(candidate ?? { commit: sourceCommit, tree: sourceTree });
}

function replayOrigin({ comparisonTarget, repairOrigin = {}, repairAttemptId, recoveredFrom, attemptId, round }) {
  return {
    comparisonTarget,
    repairAttemptId,
    attemptId: repairOrigin.attemptId ?? recoveredFrom?.attemptId ?? attemptId,
    round: repairOrigin.round ?? round,
  };
}

function replayProof(read, replay, delivered) {
  const { command, log, results, file, files = [], repairFixture } = replay;
  const result = results ?? file;
  const { source, expected, status, scenarios, runner } = result
    ? browserResult(read, replay, result)
    : { source: browserSource(replay), status: commandStatus(read, replay) };
  return {
    kind: result ? 'browser' : 'focused-command',
    repairFixture,
    command,
    source,
    expected,
    relationship: relationship(source, delivered),
    status,
    scenarios,
    ...replayCoverage(replay, runner, scenarios),
    recoveredFrom: replay.recoveredFrom,
    ...replayOrigin(replay),
    evidence: [result, log, ...files].filter(Boolean),
    attachmentGaps: files
      .map((file) => ({ file, status: read(file).status }))
      .filter(({ status }) => status !== 'verified'),
  };
}

function replayCoverage(replay, runner, scenarios = []) {
  return {
    environment: [replay.environment, replay.sourceEnvironment, fixtureEnvironment(runner)].find(Boolean),
    coverage: replay.coverage ?? scenarios.filter(({ passed }) => passed).map(({ name }) => name),
  };
}

function fixtureEnvironment(runner) {
  if (runner) return { kind: 'browser-fixture', runner };
}

function scenarioResults(data) {
  const rows = data.results ?? data.scenarios;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({ name: row?.name, passed: row?.passed }));
}

function browserResult(read, replay, file) {
  const { status, data: parsed } = proofJson(read, file);
  const data = parsed ?? {};
  const tested = browserSource(data);
  const expected = browserSource(replay);
  return {
    source: tested ?? expected,
    expected,
    runner: data.runner ?? data.sourceEnvironment,
    status: browserStatus(read, { replay, data, status, joined: relationship(tested, expected) }),
    scenarios: scenarioResults(data),
  };
}

function browserStatus(read, { replay, data, status, joined }) {
  if (status !== 'verified') return status;
  if (joined !== 'exact-commit') return 'different-candidate';
  return browserLogGap(read, replay.log) ?? browserOutcome(data, replay);
}

function browserLogGap(read, log) {
  if (!log) return;
  const { status } = read(log);
  if (status !== 'verified') return status;
}

function browserOutcome(data, replay) {
  if (unqualifiedBrowser(data, replay)) return 'unqualified';
  if ([data.passed === false, replay.exit > 0].some(Boolean)) return 'failed';
  if ([replay.repairFixture, data.sourceCommit].some(Boolean)) return fixtureOutcome(data);
  return recordedBrowserPass(data, replay);
}

function recordedBrowserPass(data, replay) {
  return [data.passed === true, replay.exit === 0].some(Boolean) ? 'passed' : 'unavailable';
}

function unqualifiedBrowser({ candidate = {}, sourceClean, sourceDiff }, replay) {
  return [replay.qualification, candidate.clean === false, sourceClean === false, sourceDiff].some(Boolean);
}

function fixtureOutcome(data) {
  const scenarios = scenarioResults(data);
  if (scenarios.some(({ passed }) => passed === false)) return 'failed';
  if (scenarios.length && scenarios.every(passingNamedScenario)) return 'passed';
  return legacyFixtureOutcome(data.observations);
}

function passingNamedScenario({ name, passed }) {
  return [typeof name === 'string', String(name).trim(), passed === true].every(Boolean);
}

function legacyFixtureOutcome(observations) {
  return Array.isArray(observations) && observations.length ? 'observed' : 'unavailable';
}

function commandStatus(read, { log, exit }) {
  const { status } = read(log);
  if (status !== 'verified') return status;
  if (exit === 0) return 'passed';
  return Number.isInteger(exit) ? 'failed' : 'unavailable';
}

function timelineRows({ repairs = [] } = {}) {
  return repairs.flatMap(({ replays = [], browserProof, browserFixture }) => [
    ...replays,
    browserProof,
    browserFixture,
  ]);
}

function workBrowserRows({ attempts = [] } = {}) {
  return attempts.flatMap(({ orderedBrowserReplay }) => [
    orderedBrowserReplay,
    (orderedBrowserReplay ?? {}).comparison,
  ]);
}

function recoveredRows({ browserReplays = [], bossChecks = [] } = {}) {
  return [...browserReplays, ...bossChecks];
}

function replayRows(record, receipt) {
  const { repairBrowserFixtures = [] } = record;
  const {
    browser,
    browserReplays = [],
    orderedBrowserReplays = [],
    focusedReplays = [],
    bossChecks = [],
    repairBrowserProof,
  } = receipt;
  return [
    browser,
    record.browser,
    ...recoveredRows(record.recoveryProof),
    ...browserReplays,
    ...orderedBrowserReplays,
    ...focusedReplays,
    ...bossChecks,
    repairBrowserProof,
    record.repairBrowserProof,
    ...repairBrowserFixtures,
    ...timelineRows(record.featureProof ?? receipt.featureProof),
    ...(record.featureProof?.current.checks ?? []).map(({ replay }) => replay),
    ...workBrowserRows(record.workProof ?? receipt.workProof),
  ].filter(Boolean);
}

function replayId({ evidence: [file = {}], kind, command, source }) {
  if (kind === 'browser' && file.sha256) return file.sha256;
  return JSON.stringify([file.sha256, kind, command, source]);
}

function preferReplay(prior, row) {
  return !prior || (prior.status === 'passed' && row.status !== 'passed');
}

function distinctReplays(read, record, receipt, delivered) {
  const rows = new Map();
  for (const replay of replayRows(record, receipt)) {
    const row = replayProof(read, replay, delivered);
    const id = replayId(row);
    if (preferReplay(rows.get(id), row)) rows.set(id, { id, ...row });
  }
  return [...rows.values()];
}

function workRows(read, { attempts = [] } = {}, delivered) {
  return attempts
    .filter(({ file }) => file)
    .map(({ file, attemptId, focusedTests, head, tree, checkout, uncommitted }) => {
      const source = proofRevision({ head, tree });
      return {
        id: file.sha256,
        kind: 'work',
        source,
        relationship: relationship(source, delivered),
        attemptId,
        commands: focusedTests,
        checkout,
        uncommitted,
        status: read(file).status,
        evidence: [file],
      };
    });
}

function ciRow(kind, ci, delivered) {
  if (!ci) return [];
  const { candidate, checks, jobs, pr, evidence, unavailable } = ci;
  return [
    {
      kind,
      source: proofRevision(candidate),
      relationship: relationship(proofRevision(candidate), delivered),
      environment: { kind: 'hosted-ci' },
      coverage: (jobs?.length ? jobs : checks)?.map(({ name, context }) => name ?? context),
      checks,
      jobs,
      pr,
      evidence: [evidence].filter(Boolean),
      unavailable,
    },
  ];
}

function contributionRevision(record, receipt) {
  if (record.contributionMerge) return proofRevision(record.contributionMerge);
  if (!record.batchDelivery) return;
  const commit = record.mergeCommit ?? record.deliveredMergeRevision;
  return contributionFromReceipt(commit, receipt.delivered);
}

function contributionFromReceipt(commit, delivered = {}) {
  if (delivered.commit === commit) return proofRevision(delivered);
  return proofRevision({ commit });
}

function batchRevisions({ tested = {} } = {}) {
  return {
    batchCandidate: proofRevision(tested),
    verificationCandidate: proofRevision({ commit: tested.verificationCommit, tree: tested.tree }),
  };
}

function landedRevision(record, receipt, batch = {}) {
  return proofRevision([record.delivered, batch.merge, proofRevision(batch), receipt.delivered].find(Boolean));
}

function revisionRoles(record, receipt) {
  const batch = record.batchDelivery ?? receipt.fullSuite;
  return {
    issueCandidate: proofRevision(record.testedIssueCandidate ?? receipt.candidate),
    contributionMerge: contributionRevision(record, receipt),
    ...batchRevisions(batch),
    delivered: landedRevision(record, receipt, batch),
    observedCheckout: proofRevision(record.observedCheckout ?? { commit: record.observedCheckoutRevision }),
  };
}

function batchObservation({ pr, tested: candidate, checks = [] } = {}) {
  return { pr, candidate, checks, unavailable: checks.length ? undefined : 'No CI observations were retained.' };
}

function ciRows(record, receipt, { delivered, issueCandidate }) {
  const issueCI = record.issueCI ?? {
    candidate: issueCandidate,
    checks: receipt.checks,
    jobs: receipt.jobs,
    evidence: record.deliveryReceipt,
  };
  if (receipt.fullSuite)
    return ciRow('batch-ci', { ...issueCI, candidate: verificationSource(receipt.fullSuite.tested) }, delivered);
  return [
    ...ciRow('issue-ci', issueCI, delivered),
    ...ciRow('batch-ci', batchVerificationCI(record.batchCI ?? observedBatch(record)), delivered),
  ];
}

function verificationSource(candidate = {}) {
  return { ...candidate, commit: candidate.verificationCommit ?? candidate.commit };
}

function batchVerificationCI(ci) {
  if (ci) return { ...ci, candidate: verificationSource(ci.candidate) };
}

function observedBatch({ batchDelivery, checks }) {
  if (batchDelivery) return batchObservation({ ...batchDelivery, checks });
}

function proofItems(read, record, receipt, revisions) {
  const { delivered, batchCandidate } = revisions;
  return [
    ...distinctReplays(read, record, receipt, delivered),
    ...workRows(read, record.workProof ?? receipt.workProof, delivered),
    ...ciRows(record, receipt, revisions),
  ].map((row) => ({
    ...row,
    batchRelationship: relationship(row.source, batchCandidate),
    ...(row.kind === 'browser' && { finalCandidate: onDeliveredTree(row) }),
  }));
}

function featureChecks({ current = {}, outstandingHosted, outstandingBrowser } = {}) {
  return {
    checks: (current.checks ?? []).map(({ command, status, reason }) => ({ command, status, reason })),
    outstandingHosted,
    outstandingBrowser,
  };
}

function onDeliveredTree({ kind, status, relationship, attachmentGaps = [], repairFixture }) {
  return [
    kind === 'browser',
    status === 'passed',
    ['exact-commit', 'same-tree'].includes(relationship),
    attachmentGaps.length === 0,
    !repairFixture,
  ].every(Boolean);
}

function deliveryReplayGap(delivered, items) {
  if (delivered?.tree && !items.some(onDeliveredTree))
    return 'No retained passing browser replay covers the delivered tree.';
}

export function deliveryProofRevisions(read, record, receipt = record) {
  const revisions = revisionRoles(record, receipt);
  const items = proofItems(read, record, receipt, revisions);
  return {
    revisions,
    verificationRerun: record.verificationRerun,
    items,
    deliveryReplayGap: deliveryReplayGap(revisions.delivered, items),
    ...featureChecks(record.featureProof ?? receipt.featureProof),
    exception: (record.childProof ?? {}).proofDecision,
  };
}
