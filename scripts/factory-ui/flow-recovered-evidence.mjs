import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, requireThat, writeJson } from './common.mjs';
import { githubCheckRuns } from './flow-ci-evidence.mjs';
import { bossCloseRecovery, recoverBossProof } from './boss-recovered-proof.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { commitIdentity, mergedIdentity } from './flow-merge-identity.mjs';
import { bossDeliveryTiming, mergeRunnerRevision, summarizeMergeTiming } from './flow-merge-timing.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { retainFlowEvidence } from './stores/flow-evidence.mjs';

const now = () => new Date().toISOString();

function recoveryFolder(root, attemptId) {
  requireThat(/^[\w-]+$/.test(attemptId), 'The recovered Merge attempt has an invalid ID.');
  const folder = join(root, '.issues/factory-ui/flow-evidence', attemptId);
  mkdirSync(folder, { recursive: true });
  return folder;
}

function readCheckpoint(path) {
  if (existsSync(path)) return JSON.parse(readFileSync(path));
}

function timingCheckpoint(path, attemptId) {
  const report = readCheckpoint(path);
  if (report) requireThat(report.attemptId === attemptId, 'Merge timing belongs to a different attempt.');
  return report;
}

function fileEvidence(key, label, path) {
  return { key, label, path, sha256: digest(readFileSync(path)) };
}

function timingIntervals({ intervals = [] } = {}) {
  return intervals.filter(({ phase, scope }) => phase !== 'unattributed' && scope !== 'delivery');
}

function recoverTiming(folder, attempt) {
  const path = join(folder, 'merge-timing.json');
  const livePath = join(folder, 'merge-timing-live.json');
  const saved = timingCheckpoint(path, attempt.id);
  let exported = saved;
  let live = timingCheckpoint(livePath, attempt.id) ??
    saved ?? {
      attemptId: attempt.id,
      startedAt: attempt.startedAt ?? null,
    };
  return {
    checkpoint({ intervals, observedUntil, ...metadata }) {
      live = summarizeMergeTiming({
        ...live,
        ...metadata,
        observedUntil,
        finishedAt: observedUntil,
        intervals: [...timingIntervals(live), ...intervals],
      });
      writeJson(livePath, live);
    },
    retain() {
      // The saved file may already be referenced by an operation or manifest.
      if (!saved) {
        writeJson(path, live);
        exported = live;
      }
      return fileEvidence('mergeTiming', 'Merge timing', path);
    },
    tail() {
      const byId = new Map(exported?.intervals.map((interval) => [interval.id, interval]));
      return live.intervals.filter(
        (interval) => interval.phase !== 'unattributed' && !isDeepStrictEqual(byId.get(interval.id), interval)
      );
    },
  };
}

async function commitDetails(provider, workspace, commit) {
  try {
    return commitIdentity(workspace, commit);
  } catch {
    return mergedIdentity(provider, commit);
  }
}

function sameCommit({ commit, tree } = {}, expected) {
  return commit === expected.commit && tree === expected.tree;
}

function matchesReceipt(saved = {}, candidate, delivered, comparisonTarget) {
  return [
    sameCommit(saved.candidate, candidate),
    sameCommit(saved.delivered, delivered),
    saved.comparisonTarget === comparisonTarget,
  ].every(Boolean);
}

function requireRecoveredPR(observed, result) {
  const pr = observed ?? {};
  const { head = {}, base = {} } = pr;
  requireThat(
    [
      pr.merged_at,
      head.sha === result.head,
      pr.merge_commit_sha === result.revision,
      base.ref === result.branch,
      pr.html_url === result.url,
    ].every(Boolean),
    'GitHub reports a different PR than the recovered Merge.'
  );
}

function recoveredCommitDetails(provider, workspace, { head, revision, batchDelivery }) {
  return Promise.all([
    commitDetails(provider, workspace, head),
    batchDelivery?.merge ?? commitDetails(provider, workspace, revision),
  ]);
}

async function recoverReceipt(flows, flow, workspace, folder, result, attempt) {
  const provider = flows.deliveryProvider(flow, workspace);
  const [candidate, delivered] = await recoveredCommitDetails(provider, workspace, result);
  const [comparisonTarget] = delivered.parents;
  const path = join(folder, 'delivery-receipt.json');
  const saved = readCheckpoint(path);
  if (matchesReceipt(saved, candidate, delivered, comparisonTarget))
    return { candidate, comparisonTarget, path, checks: saved.checks };
  const pr = await lookupFlowPR(provider, workspace.branch, result.pr, { metadataOnly: true });
  requireRecoveredPR(pr, result);
  const { checks } = await provider.ready(pr, workspace.branch, result.head);
  const receipt = {
    candidate,
    delivered,
    comparisonTarget,
    checks,
    jobs: githubCheckRuns(provider.config.repository, checks),
    ...(flow.bossBatch && { bossContributions: result.bossContributions ?? flow.bossContributions }),
  };
  writeJson(path, recoveredReceiptProof(flows.service.root, flow, result, receipt, attempt));
  return { candidate, comparisonTarget, path, checks };
}

function recoveredReceiptProof(root, flow, result, receipt, attempt) {
  const recovery = flow.bossBatch && bossCloseRecovery(flow, result);
  if (!recovery) return receipt;
  const attempts = [...recovery.attempts.filter(({ id }) => id !== attempt.id), attempt];
  return recoverBossProof(root, receipt, attempts, recovery);
}

function recoverResult(flows, flow, folder, result, attempt) {
  const workspace = flowWorkspace(flows.service, flow);
  if (result.deliveryReceipt || !workspace?.branch) return result;
  return recoverReceipt(flows, flow, workspace, folder, result, attempt).then(
    ({ candidate, comparisonTarget, path, checks }) => ({
      ...result,
      tree: candidate.tree,
      target: comparisonTarget,
      checks,
      deliveryReceipt: fileEvidence('deliveryReceipt', 'Candidate delivery receipt', path),
    })
  );
}

function recoveryInterval(owner, phase, identity, startedAt, finishedAt) {
  return {
    ...identity,
    attemptId: owner.attemptId,
    id: owner.attemptId + ':recovery:' + phase + ':' + startedAt,
    phase,
    startedAt,
    finishedAt,
    runnerRevision: mergeRunnerRevision,
  };
}

function recoveredDeliveryTiming(issueId, { batchDelivery, bossContributions }) {
  if (batchDelivery && bossContributions?.length)
    return bossContributions.map((contribution) =>
      bossDeliveryTiming(contribution.id, issueId, contribution, batchDelivery)
    );
}

function recoveredEvidence(outcome, result, file) {
  return [
    ...(outcome.evidence ?? []).filter(({ key }) => !['mergeTiming', 'deliveryReceipt'].includes(key)),
    file,
    ...[result.deliveryReceipt].filter(Boolean),
  ];
}

function receiptObservation(result) {
  return { tree: result.tree, receiptSha256: result.deliveryReceipt?.sha256 };
}

export async function retainRecoveredMergeEvidence(flows, stores, flow, owner, outcome) {
  const { root } = flows.service;
  const resumedAt = now();
  const folder = recoveryFolder(root, owner.attemptId);
  const timing = recoverTiming(folder, outcome);
  const identity = { revision: outcome.result.head, tree: outcome.result.tree, pr: outcome.result.pr };
  const interval = (phase, start, finish, details = {}) =>
    recoveryInterval(owner, phase, { ...identity, ...details }, start, finish);
  const receiptPhase = 'delivery-receipt-recovery';
  timing.checkpoint({
    observedUntil: resumedAt,
    intervals: [interval('confirmation-resume', resumedAt, resumedAt), interval(receiptPhase, resumedAt, null)],
  });
  const attempt = { ...outcome, evidence: [...(outcome.evidence ?? []), timing.retain()] };
  const result = await recoverResult(flows, flow, folder, outcome.result, attempt);
  const receiptAt = now();
  const bossDelivery = recoveredDeliveryTiming(owner.issueId, result);
  timing.checkpoint({
    observedUntil: receiptAt,
    bossDelivery,
    intervals: [interval(receiptPhase, resumedAt, receiptAt, receiptObservation(result))],
  });
  const file = timing.retain();
  const evidence = recoveredEvidence(outcome, result, file);
  const savingAt = now();
  timing.checkpoint({ observedUntil: savingAt, intervals: [interval('result-evidence-saving', savingAt, null)] });
  const evidenceGaps = await retainFlowEvidence(stores, owner.issueId, { evidence, result }, owner.attemptId, owner);
  const required = [file.path, join(folder, 'delivery-receipt.json')];
  requireThat(
    evidenceGaps.every(({ path }) => !required.includes(path)),
    'The recovered Merge receipt or timing could not be retained.'
  );
  const savedAt = now();
  timing.checkpoint({
    observedUntil: savedAt,
    intervals: [interval('result-evidence-saving', savingAt, savedAt), interval('result-confirmation', savedAt, null)],
  });
  return { ...outcome, result, evidence, evidenceGaps, mergeTimingTail: timing.tail() };
}
