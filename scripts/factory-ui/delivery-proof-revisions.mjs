import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { flowBrowserCommand } from './flow-focused-evidence.mjs';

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

export function receiptBrowserSources(receipt = {}) {
  const { candidate, fullSuite, featureProof } = receipt;
  const { batchCandidate, verificationCandidate } = batchRevisions(fullSuite);
  return [proofRevision(candidate), batchCandidate, verificationCandidate, ...repairSources(featureProof)];
}

export function receiptBrowserReplays({
  browser,
  browserReplays = [],
  orderedBrowserReplays = [],
  focusedReplays = [],
  bossChecks = [],
  featureProof,
} = {}) {
  const prior = repairRoundReplays(receiptRepairs(featureProof));
  const replays = [...prior, browser, ...browserReplays, ...orderedBrowserReplays, ...focusedReplays, ...bossChecks];
  const unique = new Map();
  for (const replay of replays.filter(Boolean).filter(isBrowserReplay)) {
    const key = receiptReplayKey(replay);
    if (!unique.has(key)) unique.set(key, replay);
  }
  return [...unique.values()];
}

export function repairRoundReplays(repairs = []) {
  return repairs.flatMap(repairReplays);
}

function repairReplays({ replays = [], repairOrigin }) {
  return replays.map((replay) => ({ repairOrigin, ...replay }));
}

function receiptReplayKey({ results, log, candidate, command }) {
  return JSON.stringify([results?.sha256, log?.sha256, candidate, command]);
}

function repairSources({ repairs = [] } = {}) {
  return repairs.map(({ candidate }) => proofRevision(candidate));
}

export function browserReplayBelongs(replay, sources) {
  const candidate = browserSource(replay);
  return sources.some((source) => relationship(candidate, source) === 'exact-commit');
}

export function deliveryBrowserReplay(read, receipt, delivered, replay) {
  if (!eligibleDeliveryReplay(receipt, delivered, replay)) return false;
  return retainedBrowserReplay(read, replay).status === 'passed';
}

function eligibleDeliveryReplay(receipt, delivered, replay) {
  return hasReplayEvidence(replay) && deliveredBrowserSource(receipt, delivered, replay);
}

function deliveredBrowserSource(receipt, delivered, replay) {
  return [
    browserSource(replay)?.tree === delivered?.tree,
    browserReplayBelongs(replay, [delivered, ...receiptBrowserSources(receipt)]),
  ].every(Boolean);
}

function hasReplayEvidence({ results, log, file, sourceCommit, repairFixture }) {
  if (results) return Boolean(log);
  return Boolean(file && sourceCommit && !repairFixture);
}

function replayOrigin({ comparisonTarget, repairOrigin = {}, repairAttemptId, recoveredFrom, attemptId, round }) {
  return {
    comparisonTarget,
    repairAttemptId,
    attemptId: [repairOrigin.attemptId, recoveredFrom?.attemptId].find((id) => id != null) ?? attemptId,
    round: repairOrigin.round ?? round,
  };
}

function replayProof(read, replay, delivered) {
  const { command, repairFixture, scope } = replay;
  const browser = isBrowserReplay(replay);
  const details = browser ? retainedBrowserReplay(read, replay) : focusedCommandReplay(read, replay);
  return {
    ...details,
    kind: browser ? 'browser' : 'focused-command',
    repairFixture,
    scope,
    command: details.command ?? command,
    relationship: relationship(details.source, delivered),
    recoveredFrom: replay.recoveredFrom,
    ...replayOrigin(replay),
  };
}

export function deliveryRepairs({ featureProof }, repairs = []) {
  return [...repairs, ...receiptRepairs(featureProof)];
}

export function focusedCommandReplays(repairs, commands = []) {
  return [...repairRoundReplays(repairs), ...commands].filter((replay) => !isBrowserReplay(replay));
}

function isBrowserReplay(replay) {
  const { command = [], results, file } = replay;
  return [results, file, flowBrowserCommand(command), requiresFocusedBrowserArchive(replay)].some(Boolean);
}

function focusedCommandReplay(read, replay) {
  const { log, files = [] } = replay;
  return {
    source: browserSource(replay),
    status: commandStatus(read, replay),
    evidence: [log, ...files].filter(Boolean),
  };
}

export function retainedBrowserReplay(read, replay) {
  const { results, file, log } = replay;
  const result = results ?? file;
  const observed = proofJson(read, result);
  const data = observed.data ?? {};
  const attachments = browserAttachments(read, replay, result, data);
  const attachmentGaps = browserAttachmentGaps(read, attachments);
  const browser = browserResult(read, replay, observed.status, data);
  return {
    ...browser,
    status: replayAttachmentStatus(browser.status, attachmentGaps),
    evidence: [result, log, ...attachments].filter((file) => file?.path),
    attachmentGaps,
  };
}

function browserAttachmentGaps(read, attachments) {
  return attachments.map((file) => ({ file, status: read(file).status })).filter(({ status }) => status !== 'verified');
}

function replayAttachmentStatus(status, [gap]) {
  return status === 'passed' && gap ? gap.status : status;
}

function browserAttachments(read, { files = [], recoveredFrom = {} }, result, observed) {
  const index = browserAttachmentIndex(result, observed.attachmentIndex);
  const attachments = [
    ...files,
    ...observedBrowserFiles(result, observed, files),
    ...indexedBrowserFiles(read, index),
    recoveredFrom.timing,
    recoveredFrom.headConfirmation,
  ];
  return [
    ...new Map(attachments.filter(Boolean).map((file) => [JSON.stringify([file.path, file.sha256]), file])).values(),
  ];
}

function browserAttachmentIndex(result, declared) {
  if (result?.attachmentIndex) return result.attachmentIndex;
  if (declared) return namedBrowserFile(result, declared.path, declared.sha256);
}

function indexedBrowserFiles(read, index) {
  if (!index) return [];
  const { data } = proofJson(read, index);
  const entries = Array.isArray(data?.attachments) ? data.attachments : [];
  return [index, ...entries.map((file) => namedBrowserFile(index, file?.path, file?.sha256))];
}

function observedBrowserFiles(result, { files }, retained) {
  const listed = Array.isArray(files) ? files : [];
  return listed
    .map((file) => ({ name: file?.name, sha256: file?.sha256 }))
    .filter(({ name, sha256 }) => !retained.some((file) => retainedBrowserFile(file, name, sha256)))
    .map(({ name, sha256 }) => namedBrowserFile(result, name, sha256));
}

function retainedBrowserFile(file, name, sha256) {
  return file?.path && basename(file.path) === name && file.sha256 === sha256;
}

function namedBrowserFile({ path, issueId } = {}, name, sha256) {
  if ([path, typeof name === 'string'].every(Boolean) && basename(name) === name)
    return { path: join(dirname(path), name), sha256, issueId };
  return {};
}

export function requiresFocusedBrowserArchive({ focusedBrowser, command: [tool, mode, ...args] = [] } = {}) {
  const browserTests = ['scripts/fixer-browser.check.mjs', 'scripts/flow-dependency-browser.check.mjs'];
  return focusedBrowser || (tool === 'node' && mode === '--test' && browserTests.some((path) => args.includes(path)));
}

function focusedArchiveStatus(read, data, files) {
  if (!qualifiedFocusedBrowser(data)) return 'invalid-results';
  const { archive } = data;
  const file = files.find(({ label }) => label === archive?.name && /\.zip$/.test(label));
  return file ? verifiedArchiveStatus(read, file, archive) : 'missing';
}

function verifiedArchiveStatus(read, file, archive) {
  if (file.sha256 !== archive.sha256) return 'digest-mismatch';
  const { status } = read(file);
  return status === 'verified' ? 'passed' : status;
}

function qualifiedFocusedBrowser(data) {
  return data.candidate?.clean === true && data.passed === true;
}

function replayCoverage({ coverage }, scenarios) {
  return coverage ?? scenarios.filter(({ passed }) => passed).map(({ name }) => name);
}

function browserEnvironment(replay, { fixture, sourceEnvironment, runner }) {
  if (fixture) return { ...sourceEnvironment, ...replay.environment, fixture };
  return [replay.environment, replay.sourceEnvironment, sourceEnvironment, fixtureEnvironment(runner)].find(Boolean);
}

function fixtureEnvironment(runner) {
  if (runner) return { kind: 'browser-fixture', runner };
}

function scenarioResults(data) {
  const rows = data.results ?? data.scenarios;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({ name: row?.name, passed: row?.passed }));
}

function browserResult(read, replay, status, data) {
  const tested = browserSource(data);
  const expected = browserSource(replay);
  const scenarios = scenarioResults(data);
  const identity = resultIdentityStatus(replay.command, data.command, status, relationship(tested, expected));
  return {
    source: tested ?? expected,
    expected,
    command: replay.command ?? data.command,
    status: identity === 'verified' ? browserStatus(read, replay, data, scenarios) : identity,
    scenarios,
    environment: browserEnvironment(replay, data),
    coverage: replayCoverage(replay, scenarios),
  };
}

function resultIdentityStatus(expectedCommand, command, status, joined) {
  if (status !== 'verified') return status;
  if (joined !== 'exact-commit') return 'different-candidate';
  return matchingBrowserCommand(expectedCommand, command) ? status : 'different-command';
}

function matchingBrowserCommand(expected, command) {
  return !expected || !command || isDeepStrictEqual(expected, command);
}

function browserStatus(read, replay, data, scenarios) {
  if (unqualifiedBrowser(data, replay)) return 'unqualified';
  if (browserFailed(data, replay, scenarios)) return 'failed';
  const outcome = browserOutcome(data, scenarios);
  return outcome === 'passed' ? passingBrowserStatus(read, replay, data) : outcome;
}

function passingBrowserStatus(read, replay, data) {
  const gap = browserLogGap(read, replay);
  if (gap) return gap;
  if (requiresFocusedBrowserArchive(replay)) return focusedArchiveStatus(read, data, replay.files ?? []);
  return 'passed';
}

function browserLogGap(read, { log, ...replay }) {
  if (!log) return optionalBrowserLog(replay) ? undefined : 'missing';
  const { status } = read(log);
  if (status !== 'verified') return status;
}

function optionalBrowserLog({ file, results, repairFixture, scope }) {
  return [file && !results, repairFixture, scope === 'work'].some(Boolean);
}

function browserFailed({ passed, failure }, { exit }, scenarios) {
  return passed === false || Boolean(failure) || Boolean(exit) || scenarios.some(({ passed }) => passed === false);
}

function browserOutcome(data, scenarios) {
  if (scenarios.length && scenarios.every(passingNamedScenario)) return 'passed';
  return legacyBrowserOutcome(data);
}

function legacyBrowserOutcome({ sourceCommit, observations }) {
  if ([sourceCommit, Array.isArray(observations), observations?.length].every(Boolean)) return 'observed';
  return 'unavailable';
}

function unqualifiedBrowser({ candidate = {}, sourceClean, sourceDiff }, replay) {
  return [replay.qualification, candidate.clean === false, sourceClean === false, sourceDiff].some(Boolean);
}

function passingNamedScenario({ name, passed }) {
  return [typeof name === 'string', String(name).trim(), passed === true].every(Boolean);
}

function commandStatus(read, { log, exit }) {
  const { status } = read(log);
  if (status !== 'verified') return status;
  if (exit === 0) return 'passed';
  return Number.isInteger(exit) ? 'failed' : 'unavailable';
}

function timelineRows({ repairs = [] } = {}) {
  return repairs.flatMap(({ browserProof, browserFixture, ...repair }) => [
    ...repairReplays(repair),
    browserProof,
    browserFixture,
  ]);
}

function workBrowserRows({ attempts = [] } = {}) {
  return attempts.flatMap(({ orderedBrowserReplay }) =>
    [orderedBrowserReplay, orderedBrowserReplay?.comparison]
      .filter(Boolean)
      .map((replay) => ({ ...replay, scope: 'work' }))
  );
}

function recoveredRows({ browserReplays = [], bossChecks = [] } = {}) {
  return [...browserReplays, ...bossChecks];
}

function replayRows(record, receipt, batch) {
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
    record.browser,
    ...batchBrowserRows(record, batch),
    browser,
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

function batchBrowserRows({ batchBrowserReplays, batchReceipt }, batch = {}) {
  return (
    batchBrowserReplays ?? receiptBrowserReplays(batch).map((replay) => archivedBatchBrowser(replay, batchReceipt))
  );
}

function archivedBatchBrowser({ results, log, files = [], ...replay }, { issueId }) {
  const owned = (file) => file && { issueId, ...file };
  return { ...replay, scope: 'boss-batch', results: owned(results), log: owned(log), files: files.map(owned) };
}

function replayId({ evidence: [file = {}], kind, command, source }) {
  if (kind === 'browser' && file.sha256) return file.sha256;
  return JSON.stringify([file.sha256, kind, command, source]);
}

function preferReplay(prior, row) {
  if (!prior) return true;
  if (prior.finalCandidate !== row.finalCandidate) return Boolean(row.finalCandidate);
  return prior.status === 'passed' && row.status !== 'passed';
}

function batchReplayReceipt(read, { batchReceipt, batchDelivery, batchRepairs = [] }) {
  const data = matchingBatchReceipt(read, batchReceipt, batchDelivery?.tested);
  if (!data) return;
  return {
    ...data,
    fullSuite: batchDelivery,
    featureProof: { repairs: [...batchRepairs, ...receiptRepairs(data.featureProof)] },
  };
}

function receiptRepairs({ repairs = [] } = {}) {
  return repairs;
}

function matchingBatchReceipt(read, file, tested) {
  const { data } = proofJson(read, file);
  if (relationship(proofRevision(data?.candidate), proofRevision(tested)) === 'exact-commit') return data;
}

function projectedReplay(read, replay, delivered, { receipt, batch }) {
  const row = replayProof(read, replay, delivered);
  if (row.kind !== 'browser') return row;
  const owner = replay.scope === 'boss-batch' ? batch : receipt;
  return {
    ...row,
    scope: receiptBrowserScope(receipt, replay),
    finalCandidate: isFinalReplay(owner, delivered, replay, row.status),
  };
}

function isFinalReplay(owner, delivered, replay, status) {
  return Boolean(owner && status === 'passed' && eligibleDeliveryReplay(owner, delivered, replay));
}

function receiptBrowserScope({ fullSuite }, { results, scope }) {
  if (scope != null || !results) return scope;
  return fullSuite ? 'boss-batch' : 'issue';
}

function distinctReplays(read, record, receipt, delivered) {
  const rows = new Map();
  const batch = batchReplayReceipt(read, record);
  for (const replay of replayRows(record, receipt, batch)) {
    const row = projectedReplay(read, replay, delivered, { receipt, batch });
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
  if (receipt.fullSuite) return ciRow('batch-ci', retainedBatchCI(receipt, issueCI), delivered);
  return [
    ...ciRow('issue-ci', issueCI, delivered),
    ...ciRow('batch-ci', record.batchCI ?? observedBatch(record), delivered),
  ];
}

function retainedBatchCI({ batchCI, fullSuite }, fallback) {
  return batchCI ? { ...fallback, ...batchCI } : { ...fallback, candidate: verificationSource(fullSuite.tested) };
}

function verificationSource(candidate = {}) {
  return { ...candidate, commit: candidate.verificationCommit ?? candidate.commit };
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
  }));
}

function featureChecks({ current = {}, outstandingHosted, outstandingBrowser } = {}) {
  return {
    checks: (current.checks ?? []).map(({ command, status, reason }) => ({ command, status, reason })),
    outstandingHosted,
    outstandingBrowser,
  };
}

function deliveryReplayGap(delivered, items, { checks, outstandingBrowser = [] }) {
  const expected = [
    outstandingBrowser.length,
    checks.some(({ command }) => flowBrowserCommand(command)),
    items.some(({ kind, repairFixture }) => kind === 'browser' && !repairFixture),
  ].some(Boolean);
  if ([expected, delivered?.tree, !items.some(({ finalCandidate }) => finalCandidate)].every(Boolean))
    return 'No retained passing browser replay covers the delivered tree.';
}

export function deliveryProofRevisions(read, record, receipt = record) {
  const revisions = revisionRoles(record, receipt);
  const items = proofItems(read, record, receipt, revisions);
  const checks = featureChecks(record.featureProof ?? receipt.featureProof);
  return {
    revisions,
    verificationRerun: record.verificationRerun,
    items,
    deliveryReplayGap: deliveryReplayGap(revisions.delivered, items, checks),
    ...checks,
    exception: (record.childProof ?? {}).proofDecision,
  };
}
