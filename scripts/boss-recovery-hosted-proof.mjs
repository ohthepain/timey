import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertProofTarget, checkedPull, githubJson, protection } from './boss-proof-github.mjs';
import { digest } from './factory-ui/common.mjs';

const contributionCheck = 'Batch contribution checks';
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function retained(file) {
  const bytes = readFileSync(file.path);
  assert.equal(digest(bytes), file.sha256, 'Changed Factory evidence: ' + file.path);
  return bytes.toString('utf8');
}

function proofBranches(config) {
  assertProofTarget(config.repository, config.target, config.batch);
  assertProofTarget(config.repository, config.target, config.receiving);
  assert.notEqual(config.batch, config.receiving, 'Use a new receiving batch.');
}

export function heldReplacement(config, failedReport, read = githubJson) {
  proofBranches(config);
  const { repository, receiving, replacementPr } = config;
  const required = protection(repository, receiving, contributionCheck, read);
  const pr = read('api', 'repos/' + repository + '/pulls/' + replacementPr);
  assert.equal(pr.number, replacementPr);
  assert.equal(pr.base.repo.full_name, repository);
  assert.ok([receiving, config.target].includes(pr.base.ref));
  assert.equal(pr.state, 'open');
  assert.equal(pr.merged_at, null);
  const tip = read('api', 'repos/' + repository + '/branches/' + encodeURIComponent(receiving)).commit.sha;
  assert.equal(failedReport.base, tip);
  assert.equal(failedReport.revision, pr.head.sha);
  const commit = read('api', 'repos/' + repository + '/git/commits/' + pr.head.sha);
  assert.equal(failedReport.snapshot_tree, commit.tree.sha);
  assert.equal(failedReport.passed, false);
  const checks = failedReport.checks.filter(({ passed }) => passed === false).map(({ name }) => name);
  assert.ok(checks.length);
  return {
    repository,
    pr: pr.number,
    head: pr.head.sha,
    tree: commit.tree.sha,
    target: tip,
    required,
    branch: receiving,
    observedAt: new Date().toISOString(),
    failedReport,
    checks,
  };
}

function checkDelivery(pr, receipt) {
  assert.equal(receipt.pr, pr.number);
  assert.equal(receipt.revision, pr.landed);
  assert.deepEqual(pr.parents, [receipt.target, pr.head]);
  assert.equal(receipt.tested.commit, pr.head);
  assert.equal(receipt.tested.tree, pr.tree);
}

function checkDeferral(batch, decision, repair, original) {
  const { failure, culprit, probes } = decision;
  const deferred = batch.deferrals[culprit];
  assert.ok(decision.repairStop && decision.rebuilt);
  const attempt = repair.attempts.findLast(({ failure: failed }) => failed.revision.commit === failure.head);
  assert.ok(attempt?.finishedAt, 'No completed guarded repair of the triggering failure.');
  assert.equal(attempt.failure.revision.tree, failure.tree);
  assert.equal(attempt.failure.revision.comparisonTarget, failure.target);
  const repairedChecks = new Set(attempt.failure.checks.map(({ name }) => name));
  assert.ok(
    failure.checks.every((name) => repairedChecks.has(name)),
    'Missing triggering check in repair.'
  );
  assert.equal(probes[0].status, 'failed');
  assert.deepEqual(probes[0].candidate, { head: failure.head, tree: failure.tree, target: failure.target });
  assert.deepEqual(
    probes
      .slice(1)
      .filter((probe) => probe.status === 'passed')
      .map(({ issue }) => issue),
    [culprit]
  );
  assert.ok(decision.excluded.includes(culprit) && !batch.included[culprit]);
  assert.equal(deferred.contribution.pr, original.number);
  assert.equal(deferred.contribution.revision, original.landed);
  assert.equal(deferred.deferralId, batch.issue + ':' + failure.head);
  return deferred;
}

function checkRejoin(replacement, held, rejoinResult, reports, deferred, failure) {
  assert.equal(held.branch, replacement.branch);
  assert.equal(held.pr, replacement.number);
  assert.equal(held.target, replacement.parents[0]);
  assert.ok(Date.parse(held.observedAt) <= Date.parse(replacement.mergedAt));
  assert.deepEqual(held.checks.filter((name) => failure.checks.includes(name)).sort(), [...failure.checks].sort());
  const proof = rejoinResult.rejoin;
  assert.equal(proof.deferralId, deferred.deferralId);
  assert.deepEqual(proof.checks, failure.checks);
  checkDelivery(replacement, { ...rejoinResult, tested: proof.candidate });
  assert.equal(proof.target, held.target);
  const matching = reports.filter(
    (report) =>
      report.revision === replacement.head && report.snapshot_tree === replacement.tree && report.base === proof.target
  );
  const passed = matching.flatMap(({ checks }) =>
    checks.filter((c) => c.passed === true && !c.skipped && c.command?.[0] !== 'skipped').map((c) => c.name)
  );
  assert.ok(
    failure.checks.length && failure.checks.every((name) => passed.includes(name)),
    'Missing the original check on the qualified replacement.'
  );
  return { rejoin: proof, reports: matching };
}

export function recoverySequence(batch, repair, pulls, held, rejoinResult, reports) {
  const { original, final, replacement } = pulls;
  const decision = batch.rebuilds.at(-1);
  const deferred = checkDeferral(batch, decision, repair, original);
  checkDelivery(final, batch.delivery);
  assert.notEqual(final.tree, decision.failure.tree);
  assert.notEqual(original.number, replacement.number);
  const qualified = checkRejoin(replacement, held, rejoinResult, reports, deferred, decision.failure);
  return { decision, deferred, repair, original, final, held, replacement, ...qualified };
}

function mergedPull(repository, branch, number, expected) {
  const pull = checkedPull(repository, branch, number, expected);
  for (const job of pull.jobs) {
    const saved = githubJson('api', 'repos/' + repository + '/actions/jobs/' + job.id);
    assert.ok(
      Date.parse(saved.completed_at) <= Date.parse(pull.mergedAt),
      'Required job finished after merge: ' + job.name
    );
    job.completedAt = saved.completed_at;
  }
  return pull;
}

function collect(config) {
  const { repository, target, receiving } = config;
  const batch = readJson(config.batchRecord);
  assert.equal(batch.branch, config.batch);
  const decision = batch.rebuilds.at(-1);
  const original = mergedPull(
    repository,
    batch.branch,
    batch.deferrals[decision.culprit].contribution.pr,
    contributionCheck
  );
  const final = mergedPull(repository, target, batch.delivery.pr, 'test');
  const rebuilt = githubJson('api', 'repos/' + repository + '/git/commits/' + decision.rebuilt);
  assert.equal(rebuilt.tree.sha, final.tree, 'The rebuilt tree must match the landed tree.');
  const result = readJson(config.replacementResult);
  const replacement = mergedPull(repository, receiving, config.replacementPr, contributionCheck);
  const held = readJson(config.held);
  assert.equal(held.repository, repository);
  const manifest = readJson(config.replacementManifest);
  const reports = result.rejoin.evidence
    .filter(({ key }) => key === 'report')
    .map(({ path }) => {
      const file = manifest.files.find(
        (entry) => entry.path === path && entry.attemptIds?.includes(config.replacementAttempt)
      );
      assert.ok(file, 'Missing retained replacement report: ' + path);
      return JSON.parse(retained(file));
    });
  const index = decision.repairs.find(({ label }) => label === 'Merge repair index');
  const repair = readJson(index.path);
  assert.equal(repair.delivery.pr, final.number);
  assert.equal(repair.delivery.candidate.tree, final.tree);
  const results = decision.repairs.filter(({ label }) => label === 'Merge repair result');
  for (const file of results) {
    assert.ok(repair.attempts.some(({ result: saved }) => saved?.sha256 === file.sha256));
    retained(file);
  }
  assert.ok(results.length);
  const logs = repair.attempts.flatMap(({ failure }) =>
    (failure.checks ?? []).filter((c) => c.log).map((c) => ({ name: c.name, text: retained(c.log) }))
  );
  assert.ok(logs.length, 'Retain the triggering check log.');
  return {
    repository,
    logs,
    ...recoverySequence(batch, repair, { original, final, replacement }, held, result, reports),
  };
}

function main([phase, path]) {
  const config = readJson(path);
  proofBranches(config);
  const { repository, batch, target } = config;
  if (phase === 'preflight')
    return {
      batch: protection(repository, batch, contributionCheck),
      receiving: protection(repository, config.receiving, contributionCheck),
      target: protection(repository, target, 'test'),
    };
  if (phase === 'held') return heldReplacement(config, readJson(config.failedReplacementReport));
  assert.equal(phase, 'collect');
  return collect(config);
}

if (import.meta.main) console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
