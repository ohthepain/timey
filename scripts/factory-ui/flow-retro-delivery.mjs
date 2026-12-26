import { localDeliveryIdentity, repairRoundReplay, resolveDeliveryReceipt } from './flow-repair-evidence.mjs';
import { bossDeliveryTiming, recordedBossSlotWait } from './flow-merge-timing.mjs';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { contributionOrigin } from './boss-batches.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { deliveryTarget, mergeAttempts } from './flow-block-data.mjs';
import { digest, git, requireThat } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { writeDiscussionEvidence } from './discussion-evidence.mjs';
import { hydrateProjectEvidence } from './stores/runtime.mjs';

export function readRetroEvidence(root, { path, sha256 }, parentPath) {
  const bytes = readFileSync(retainedEvidencePath(root, path, sha256, parentPath));
  requireThat(digest(bytes) === sha256, 'The retained evidence digest changed.');
  return bytes;
}

function savedRepairIndex(root, attemptId) {
  if (!/^[\w-]{1,200}$/.test(attemptId)) return;
  const path = join(realpathSync(root), '.issues/factory-ui/flow-evidence', attemptId, 'repair-index.json');
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path)
    return { path, sha256: digest(readFileSync(path)) };
}

export function retroRepairIndex(root, attempt) {
  const { id: attemptId, evidence = [], contribution } = attempt;
  let file;
  try {
    file = evidence.find(({ label }) => label === 'Merge repair index') ?? savedRepairIndex(root, attemptId);
    if (!file) return missingRepairIndex(attempt);
    const index = JSON.parse(readRetroEvidence(root, file));
    validateRepairIndex(index, attemptId);
    return { ...index, file, contribution };
  } catch (error) {
    return { attemptId, contribution, unavailable: error.message, file };
  }
}

function missingRepairIndex({ id: attemptId, contribution, status }) {
  if (contribution?.repaired || status === 'uncertain')
    return { attemptId, contribution, unavailable: 'No repair index was retained for this Merge attempt.' };
}

function validateRepairIndex(index, attemptId) {
  requireThat(
    index.attemptId === attemptId && Array.isArray(index.attempts),
    'The repair index does not match the saved Merge attempt.'
  );
}

function receiptReplays({ browser, browserReplays = [], focusedReplays = [], bossChecks = [] } = {}) {
  return [browser, ...browserReplays, ...focusedReplays, ...bossChecks].filter(Boolean);
}

function recordedRepairOrigins({ repairs = [] } = {}) {
  return repairs.map(({ repairOrigin, ...repair }) => repairOrigin ?? repair);
}

function repairOrigins(data = {}) {
  return [
    ...receiptReplays(data).map(({ repairOrigin }) => repairOrigin),
    data.repairBrowserProof,
    ...recordedRepairOrigins(data.featureProof),
  ].filter((origin) => origin?.attemptId && Number.isInteger(origin.round));
}

function originMatches({ round, conversation = {} }, origin) {
  return (
    round === origin.round && ['threadId', 'turnId'].every((key) => !origin[key] || origin[key] === conversation[key])
  );
}

function linkedRepair(index, { attemptId, origins, contribution, receipt }) {
  const rounds = matchingRepairRounds(index, origins, receipt.attemptId === attemptId);
  if (rounds.length)
    return {
      ...index,
      attempts: rounds.map((round) => retainRoundReplays(round, receipt, attemptId)),
      receipt: receipt.file,
    };
  return repairOriginGap(index, attemptId, contribution, origins);
}

function repairOriginGap(index, attemptId, contribution, origins) {
  if (index?.unavailable) return index;
  if (origins.length)
    return {
      attemptId,
      contribution,
      unavailable: 'The recorded repair attempt, round or turn could not be resolved.',
    };
}

function matchingRepairRounds({ attempts = [] } = {}, origins, ownsReceipt) {
  if (ownsReceipt || !origins.length) return attempts;
  return attempts.filter((entry) => origins.some((origin) => originMatches(entry, origin)));
}

function repairIndexFor(root, attempts, attemptId, contribution) {
  const attempt = attempts.find(({ id }) => id === attemptId);
  if (attempt) return retroRepairIndex(root, { ...attempt, contribution });
}

function deliveryRepairs(root, flow, { attempt, data, file }, contribution) {
  const links = new Map();
  if (attempt) links.set(attempt.id, []);
  for (const origin of repairOrigins(data)) {
    const origins = links.get(origin.attemptId) ?? [];
    origins.push(origin);
    links.set(origin.attemptId, origins);
  }
  const attempts = mergeAttempts(flow);
  return [...links].flatMap(
    ([attemptId, origins]) =>
      linkedRepair(repairIndexFor(root, attempts, attemptId, contribution), {
        attemptId,
        origins,
        contribution,
        receipt: { root, data, file, attemptId: attempt?.id },
      }) ?? []
  );
}

function retainRoundReplays(round, { root, data }, attemptId) {
  const { repairedRevision: candidate, replays: recorded = [] } = round;
  if (!candidate?.tree) return round;
  const replays = receiptReplays(data).filter(
    (entry) => replayMatches(entry.candidate, candidate) && replayRoundMatches(entry, attemptId, round.round)
  );
  const unique = new Map([...replays, ...recorded].map((entry) => [replayDigest(entry), entry]));
  const passingBrowser = repairRoundReplay(root, { ...round, replays: [...unique.values()] }, attemptId);
  return { ...round, replays: [...unique.values()], passingBrowser };
}

function replayRoundMatches({ repairOrigin }, attemptId, round) {
  return !repairOrigin || (repairOrigin.attemptId === attemptId && repairOrigin.round === round);
}

function replayDigest({ results = {}, log = {}, command }) {
  return [results.sha256, log.sha256, JSON.stringify(command)].find(Boolean);
}

function replayMatches({ head, commit = head, tree } = {}, candidate) {
  return [tree === candidate.tree, commit === candidate.commit].every(Boolean);
}

function slotWaitFromAttempt(root, { id, evidence = [] } = {}) {
  const ref = evidence.find(({ key }) => key === 'mergeTiming');
  if (!ref) return;
  try {
    const { attemptId, intervals = [] } = JSON.parse(readRetroEvidence(root, ref));
    if (attemptId === id) return recordedBossSlotWait(intervals);
  } catch {
    // The timing projection marks missing boundaries unknown.
  }
}

function deliveryHistory(root, flow, expected, contribution) {
  const receipt = resolveDeliveryReceipt(root, flow, expected);
  const { attempt, result, data, file, unavailable } = receipt;
  return {
    attempt,
    data,
    history: {
      attemptId: attempt?.id,
      deliveryReceipt: file,
      unavailable,
      repairs: deliveryRepairs(root, flow, receipt, contribution),
    },
    result,
  };
}

function contributionHistory(root, flow, issueId, batch, expected) {
  const { issue: batchIssueId, delivery } = batch;
  const { head, tree = localDeliveryIdentity(root, head)?.tree } = expected;
  const { pr, revision } = expected;
  const contribution = { issueId, batchIssueId, pr, head, revision, tree };
  const { issue: receiptBatchIssueId } = contributionOrigin(batch, expected);
  const entry = deliveryHistory(root, flow, { ...expected, tree, batchIssueId: receiptBatchIssueId }, contribution);
  return {
    ...entry,
    contribution: { ...contribution, repaired: hasRepairs(entry.history, batch, issueId) },
    history: { ...entry.history, timing: contributionTiming(root, entry, contribution, expected, delivery) },
  };
}

function hasRepairs({ repairs }, batch, issueId) {
  return batch.repairs?.includes(issueId) === true || repairs.some(({ attempts = [] }) => attempts.length > 0);
}

function contributionTiming(root, { attempt, history, result = {} }, { issueId, batchIssueId }, expected, delivery) {
  return bossDeliveryTiming(
    issueId,
    batchIssueId,
    {
      ...expected,
      ...contributionTimes(root, result, expected, attempt),
      attemptId: [attempt?.id, expected.attemptId].find(Boolean),
      receiptSha256: [history.deliveryReceipt?.sha256, expected.receiptSha256].find(Boolean),
    },
    delivery
  );
}

function contributionTimes(root, result, expected, attempt) {
  return {
    slotWait: [expected.slotWait, result.slotWait, slotWaitFromAttempt(root, attempt)].find(Boolean),
    mergedAt: expected.mergedAt ?? result.mergedAt,
  };
}

async function historyIssue(service, id) {
  const { flow } = await service.projectStores.readIssue(id);
  const evidenceUnavailable = await hydrateProjectEvidence(service, id).then(
    () => undefined,
    (error) => error.message
  );
  return { flow, evidenceUnavailable };
}

async function contributionAttempt(service, batch, issueId, expected) {
  try {
    const { flow, evidenceUnavailable } = await historyIssue(service, issueId);
    const entry = contributionHistory(service.root, flow, issueId, batch, expected);
    return { ...entry, history: { ...entry.history, evidenceUnavailable } };
  } catch (error) {
    return { contribution: { issueId, ...expected }, history: { repairs: [], unavailable: error.message } };
  }
}

export function bossBatchContributionHistory(service, batch) {
  return Promise.all(
    Object.entries(batch.included).map(([id, expected]) => contributionAttempt(service, batch, id, expected))
  );
}

function recordedBatchResult(flow) {
  return mergeAttempts(flow)
    .filter(({ status }) => status === 'completed')
    .findLast(({ result }) => result?.pr)?.result;
}

function sealedBatch(issue, flow) {
  const final = recordedBatchResult(flow);
  const included = Object.fromEntries((flow.bossContributions ?? []).map(({ id, ...entry }) => [id, entry]));
  return { issue, included, delivery: final?.batchDelivery, carriedFrom: flow.bossBatchCarriedFrom };
}

async function savedBossBatch(service, issueId, flow) {
  const batch = await coordinatedBatch(service, issueId, flow);
  return batch?.id === flow.bossBatch ? batch : sealedBatch(issueId, flow);
}

async function coordinatedBatch({ root, projectStores }, issueId, flow) {
  return retroBossDelivery({ root, projectStores }, flow)
    ?.batch(issueId)
    .catch(() => undefined);
}

function retroBossDelivery({ root, projectStores }, flow) {
  const config = bossDeliveryConfig(root);
  const coordination = projectStores?.coordination;
  if ([config, coordination].every(Boolean))
    return new BossDelivery(coordination, config.repository, deliveryTarget(flow).branch);
}

export async function bossContributionDelivery(service, flow, issueId, merged, batch, candidateTree) {
  const entry = contributionHistory(service.root, flow, issueId, batch, {
    ...merged,
    ...batch.included[issueId],
    tree: candidateTree,
  });
  const enclosing = await enclosingDelivery(service, batch.issue, batch.delivery);
  return withEnclosingHistory(entry, batch.issue, enclosing);
}

async function enclosingDelivery(service, issueId, delivery) {
  try {
    const { flow, evidenceUnavailable } = await historyIssue(service, issueId);
    const retained = delivery ?? retainedBatchDelivery(service.root, flow);
    const entry = enclosingHistory(service.root, flow, retained);
    return { ...entry, delivery: retained, history: { ...entry.history, evidenceUnavailable } };
  } catch (error) {
    return { delivery, history: { unavailable: error.message } };
  }
}

function enclosingHistory(root, flow, { pr, revision, receiptSha256, tested = {} } = {}) {
  if (!tested.tree) return { history: { unavailable: 'The batch verification commit and tree were not recorded.' } };
  return deliveryHistory(root, flow, { head: tested.commit, tree: tested.tree, pr, revision, receiptSha256 });
}

function retainedBatchDelivery(root, flow) {
  const final = recordedBatchResult(flow);
  if (!final) return;
  return final.batchDelivery ?? observedBatchDelivery(root, flow, final);
}

function observedBatchDelivery(root, flow, result) {
  if (result.mergeOrigin !== 'observed-merged') return;
  const tree = localDeliveryIdentity(root, result.head)?.tree;
  const { data = {}, result: recovered = {} } = resolveDeliveryReceipt(root, flow, { ...result, tree });
  return recovered.batchDelivery ?? data.fullSuite;
}

function matchesRevision(expected, actual) {
  return ['commit', 'tree'].every((key) => !expected?.[key] || expected[key] === actual?.[key]);
}

function matchesAcceptedDelivery(record, { accepted_result, closure = {} }) {
  const candidate = record.testedIssueCandidate ?? { commit: record.head, tree: record.candidateTree };
  return [
    !accepted_result || record.head === accepted_result.revision,
    matchesRevision(closure.candidate, candidate),
    matchesRevision(closure.delivered, record.delivered),
  ].every(Boolean);
}

function matchesMerge(record, merged) {
  if (!merged) return true;
  return [
    record.number === merged.pr,
    merged.head == null || record.head === merged.head,
    record.mergeCommit === merged.revision,
  ].every(Boolean);
}

function matchingCloseRecord(root, ref, merged, report = {}) {
  if (!ref) return;
  try {
    const record = JSON.parse(readRetroEvidence(root, ref));
    if ([matchesMerge(record, merged), matchesAcceptedDelivery(record, report)].every(Boolean)) return record;
  } catch {
    // Historical Close may be unavailable. The batch issue can supply delivery.
  }
}

async function issueContribution(service, flow, issueId, merged, closeRef) {
  const batch = await retroContributionBatch(service, flow, issueId, merged);
  const close = matchingCloseRecord(service.root, closeRef, merged) ?? {};
  const enclosing = await enclosingDelivery(service, batch.issue, close.batchDelivery);
  const entry = contributionHistory(
    service.root,
    flow,
    issueId,
    { ...batch, delivery: enclosing.delivery },
    {
      ...merged,
      tree: close.candidateTree ?? merged.tree,
      mergedAt: close.mergedAt ?? merged.mergedAt,
    }
  );
  return withEnclosingHistory(entry, batch.issue, enclosing);
}

async function retroContributionBatch(service, flow, issueId, merged) {
  const boss = retroBossDelivery(service, flow);
  return (await boss?.contributionBatch(issueId, merged).catch(() => undefined)) ?? merged.batch;
}

function withEnclosingHistory(entry, issueId, enclosing) {
  return {
    ...entry,
    enclosing,
    history: { ...entry.history, batch: { issueId, delivery: enclosing.delivery, ...enclosing.history } },
  };
}

function repairDiff(root, directory, entry, round) {
  const before = round.failure.revision;
  const after = round.repairedRevision;
  if (!after) return;
  const identified = [before, after].every(
    (revision) =>
      /^[a-f0-9]{40,64}$/.test(revision?.commit) && localDeliveryIdentity(root, revision.commit)?.tree === revision.tree
  );
  if (!identified) return { unavailable: 'The recorded repair commits or trees could not be verified locally.' };
  return retainDiff(root, directory, entry.attemptId + '-repair-' + round.round, before.commit, after.commit);
}

function retainDiff(root, directory, id, before, after) {
  try {
    const diff = git(root, 'diff', '--no-ext-diff', '--no-textconv', before, after, '--');
    return writeDiscussionEvidence(directory, id + '.diff', diff);
  } catch {
    return { unavailable: 'Git could not produce a diff for the recorded repair revisions.' };
  }
}

export function withRepairDiffs(root, directory, entry) {
  if (!entry.attempts) return entry;
  return {
    ...entry,
    attempts: entry.attempts.map((round) => ({ ...round, repairDiff: repairDiff(root, directory, entry, round) })),
  };
}

export function closeBossHistory(root, directory, { history }) {
  const repairs = (entries = []) => entries.map((entry) => withRepairDiffs(root, directory, entry));
  const { batch } = history;
  return { ...history, repairs: repairs(history.repairs), batch: { ...batch, repairs: repairs(batch.repairs) } };
}

async function retroBossBatch(service, issueId, flow) {
  const batch = await savedBossBatch(service, issueId, flow);
  const children = await bossBatchContributionHistory(service, batch);
  const delivery = batch.delivery ?? retainedBatchDelivery(service.root, flow);
  const enclosing = { ...enclosingHistory(service.root, flow, delivery), delivery };
  const { deliveryReceipt, unavailable } = enclosing.history;
  return children.map((entry) => ({
    ...entry,
    enclosing,
    history: { ...entry.history, batch: { issueId, delivery: enclosing.delivery, deliveryReceipt, unavailable } },
  }));
}

export async function retroBatchContributions(service, issueId, flow, closeRef) {
  if (flow.bossBatch) return retroBossBatch(service, issueId, flow);
  const contributions = mergeAttempts(flow).filter(({ status, result }) => status === 'completed' && result?.batch);
  const results = new Map(contributions.map(({ result }) => [result.revision, result]));
  return Promise.all(
    [...results.values()].map((result) => issueContribution(service, flow, issueId, result, closeRef))
  );
}

export function closeDeliveryReference(root, report, flow, attempts = []) {
  const merged = mergedDelivery(flow);
  const accepted = report.accepted_result?.evidence;
  const evidence = accepted ?? attempts.filter(({ kind }) => kind === 'close').flatMap(({ evidence = [] }) => evidence);
  const filename = accepted ? (ref) => ref.source ?? ref.path : (ref) => ref.path;
  return evidence.findLast((ref) => {
    const file = filename(ref);
    return file && basename(file) === 'merged-delivery.json' && matchingCloseRecord(root, ref, merged, report);
  });
}
