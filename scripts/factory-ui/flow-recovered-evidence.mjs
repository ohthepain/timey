import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, requireThat, writeJson } from './common.mjs';
import { githubCheckRuns } from './flow-ci-evidence.mjs';
import { bossCloseRecovery, recoverBossProof } from './boss-recovered-proof.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { commitIdentity, mergedIdentity } from './flow-merge-identity.mjs';
import { summarizeMergeTiming } from './flow-merge-timing.mjs';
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
  return intervals.filter(({ phase }) => phase !== 'unattributed');
}

function writeTimingCheckpoint(path, attempt, resumedAt, live = {}) {
  const { startedAt = attempt.startedAt ?? null, observedUntil = resumedAt, finishedAt = resumedAt } = live;
  writeJson(
    path,
    summarizeMergeTiming({
      ...live,
      attemptId: attempt.id,
      startedAt,
      observedUntil,
      finishedAt,
      intervals: timingIntervals(live),
    })
  );
}

function recoverTiming(folder, attempt, resumedAt) {
  const path = join(folder, 'merge-timing.json');
  const live = timingCheckpoint(join(folder, 'merge-timing-live.json'), attempt.id);
  const saved = timingCheckpoint(path, attempt.id);
  if (!saved) writeTimingCheckpoint(path, attempt, resumedAt, live);
  const exported = new Set(timingIntervals(saved).map(({ id }) => id));
  const tail = saved ? timingIntervals(live).filter(({ id }) => !exported.has(id)) : [];
  return { file: fileEvidence('mergeTiming', 'Merge timing', path), tail };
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

async function recoverReceipt(flows, flow, workspace, folder, result, attempt) {
  const provider = flows.deliveryProvider(flow, workspace);
  const { head, revision } = result;
  const [candidate, delivered] = await Promise.all([
    commitDetails(provider, workspace, head),
    result.batchDelivery?.merge ?? commitDetails(provider, workspace, revision),
  ]);
  const [comparisonTarget] = delivered.parents;
  const path = join(folder, 'delivery-receipt.json');
  const saved = readCheckpoint(path);
  if (matchesReceipt(saved, candidate, delivered, comparisonTarget))
    return { comparisonTarget, path, checks: saved.checks };
  const pr = await lookupFlowPR(provider, workspace.branch, result.pr, { metadataOnly: true });
  requireRecoveredPR(pr, result);
  const { checks } = await provider.ready(pr, workspace.branch, head);
  const receipt = {
    candidate,
    delivered,
    comparisonTarget,
    checks,
    jobs: githubCheckRuns(provider.config.repository, checks),
    ...(flow.bossBatch && { bossContributions: result.bossContributions ?? flow.bossContributions }),
  };
  writeJson(path, recoveredReceiptProof(flows.service.root, flow, result, receipt, attempt));
  return { comparisonTarget, path, checks };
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
  return recoverReceipt(flows, flow, workspace, folder, result, attempt).then(({ comparisonTarget, path, checks }) => ({
    ...result,
    target: comparisonTarget,
    checks,
    deliveryReceipt: fileEvidence('deliveryReceipt', 'Candidate delivery receipt', path),
  }));
}

function recoveryInterval(owner, phase, startedAt, finishedAt) {
  return { attemptId: owner.attemptId, id: owner.attemptId + ':recovery:' + phase, phase, startedAt, finishedAt };
}

export async function retainRecoveredMergeEvidence(flows, stores, flow, owner, outcome) {
  const { root } = flows.service;
  const resumedAt = now();
  const folder = recoveryFolder(root, owner.attemptId);
  const { file, tail } = recoverTiming(folder, outcome, resumedAt);
  const attempt = { ...outcome, evidence: [...(outcome.evidence ?? []), file] };
  const result = await recoverResult(flows, flow, folder, outcome.result, attempt);
  const evidence = [
    ...(outcome.evidence ?? []).filter(({ key }) => !['mergeTiming', 'deliveryReceipt'].includes(key)),
    file,
  ];
  if (result.deliveryReceipt) evidence.push(result.deliveryReceipt);
  const savingAt = now();
  const evidenceGaps = await retainFlowEvidence(stores, owner.issueId, { evidence, result }, owner.attemptId, owner);
  const required = [file.path, join(folder, 'delivery-receipt.json')];
  requireThat(
    evidenceGaps.every(({ path }) => !required.includes(path)),
    'The recovered Merge receipt or timing could not be retained.'
  );
  const savedAt = now();
  const mergeTimingTail = [
    ...tail,
    recoveryInterval(owner, 'confirmation-resume', resumedAt, resumedAt),
    recoveryInterval(owner, 'result-evidence-saving', savingAt, savedAt),
    recoveryInterval(owner, 'result-confirmation', savedAt, null),
  ];
  return { ...outcome, result, evidence, evidenceGaps, mergeTimingTail };
}
