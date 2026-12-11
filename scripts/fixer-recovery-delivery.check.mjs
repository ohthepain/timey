import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { replayBossContributions } from './factory-ui/boss-batch-proof.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { deliveryProofRevisions, readProofAttachment } from './factory-ui/delivery-proof-revisions.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { groupClosureSnapshot } from './factory-ui/flow-group-closure.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { collectEvidence } from './factory-ui/stores/evidence.mjs';

const command = ['node', '--test', 'scripts/fixer-browser.check.mjs'];
const scenario = 'Browser sees two Fixers recover through one Boss restart with PostgreSQL offline';
const requirements = [{ command, check: command.join(' ') }];

function commitIdentity(root, rev) {
  return { commit: git(root, 'rev-parse', rev), tree: git(root, 'rev-parse', rev + '^{tree}') };
}

function saveJson(path, data) {
  const contents = JSON.stringify(data, null, 2) + '\n';
  writeFileSync(path, contents);
  return { path, sha256: digest(contents) };
}

function closeSnapshot(root, batch, receipt) {
  const { candidate, delivered, bossContributions, fullSuite: batchDelivery } = batch;
  const issue = { id: 'recovery-batch' };
  const flow = {
    issueId: issue.id,
    bossBatch: { id: issue.id },
    bossContributions,
    blocks: [
      {
        kind: 'merge',
        attempts: [
          {
            status: 'completed',
            result: {
              pr: batchDelivery.pr,
              head: candidate.commit,
              revision: delivered.commit,
              batchDelivery,
              deliveryReceipt: receipt,
            },
          },
        ],
      },
    ],
  };
  return groupClosureSnapshot(root, issue, flow, root).groupProof;
}

function recoveryChild(snapshot) {
  return snapshot.children[0].children[0].requirements[0];
}

function fixtureBatch(work, delivered, check) {
  const child = { id: 'fixer-recovery', title: 'PostgreSQL recovery', requirements };
  return {
    candidate: delivered,
    delivered,
    fullSuite: { tested: delivered, merge: delivered, pr: 1 },
    bossContributions: [
      {
        id: 'fixer-contribution',
        title: 'Fixer contribution',
        head: work.commit,
        tree: work.tree,
        revision: work.commit,
        pr: 2,
        requirements,
        children: [child],
      },
    ],
    bossChecks: [check],
  };
}

function checkRecoveryArchive(folder, archive, delivered) {
  const operations = JSON.parse(execFileSync('unzip', ['-p', archive.path, 'operations.json']));
  assert.deepEqual(operations.candidate, { ...delivered, uncommitted: false });
  assert.equal(operations.outage.code, 'STORE_UNAVAILABLE');
  assert.notEqual(operations.before.pid, operations.after.pid);
  assert.equal(operations.before.port, operations.after.port);
  assert.equal(new Set(operations.restartIds).size, 1);
  assert.deepEqual(
    operations.outcomes.map(({ status }) => status),
    ['completed', 'completed']
  );
  assert.equal(operations.durableConfirmations.length, 2);
  execFileSync('unzip', ['-q', archive.path, 'trace.zip', '-d', folder]);
  const tracePath = join(folder, 'trace.zip');
  assert.match(execFileSync('unzip', ['-Z1', tracePath], { encoding: 'utf8' }), /\.trace\b/);
  return readFileSync(tracePath);
}

async function assertRetainedArchive(root, folder, receipt, snapshot, archive) {
  const artifacts = await openArtifactStore(
    { id: 'fixture-files', kind: 'files', directory: join(folder, 'artifacts') },
    { root, projectId: 'fixer-recovery' }
  );
  const evidence = await collectEvidence({ root, flow: { receipt, snapshot }, artifacts });
  assert.deepEqual(evidence.gaps, []);
  const retained = evidence.files.find(({ sha256 }) => sha256 === archive.sha256);
  assert.equal(retained.ref.mediaType, 'application/zip');
  const bytes = await artifacts.get(retained.ref);
  assert.equal(digest(bytes), archive.sha256);
  return bytes;
}

test('Boss retains the delivered PostgreSQL recovery archive in child Close proof', { timeout: 120_000 }, async (t) => {
  const root = process.cwd();
  const work = commitIdentity(root, 'HEAD^');
  const delivered = commitIdentity(root, 'HEAD');
  assert.notEqual(work.tree, delivered.tree);
  const evidence = join(root, '.issues', 'evidence');
  mkdirSync(evidence, { recursive: true });
  const folder = mkdtempSync(join(evidence, 'fixer-recovery-delivery-'));
  t.diagnostic('Evidence directory: ' + folder);
  const context = { signal: t.signal, onProgress() {} };
  const [{ check }] = await replayBossContributions(
    context,
    { checkout: root },
    folder,
    { head: delivered.commit, tree: delivered.tree },
    [{ requirements }],
    executeCommand
  );
  assert.equal(check.exit, 0, readFileSync(check.log.path, 'utf8'));
  assert.deepEqual(check.candidate, delivered);
  const archive = check.files.find(({ label }) => label === 'fixer-recovery-proof.zip');
  const trace = checkRecoveryArchive(folder, archive, delivered);
  const batch = fixtureBatch(work, delivered, check);
  const revisions = deliveryProofRevisions((file) => readProofAttachment(root, file), batch);
  assert.equal(revisions.deliveryReplayGap, undefined);
  assert.ok(revisions.items.some((item) => item.finalCandidate && item.coverage.includes(scenario)));
  const receipt = saveJson(join(folder, 'delivery-receipt.json'), { ...batch, proofRevisions: revisions });
  const close = () => closeSnapshot(root, batch, receipt);
  const snapshot = close();
  const retained = recoveryChild(snapshot);
  assert.equal(retained.status, 'satisfied');
  assert.deepEqual(retained.result.candidate, delivered);
  assert.ok(retained.evidence.some(({ sha256 }) => sha256 === archive.sha256));
  const saved = saveJson(join(folder, 'child-close.json'), snapshot);
  const bytes = await assertRetainedArchive(root, folder, receipt, saved, archive);
  try {
    rmSync(archive.path);
    assert.match(recoveryChild(close()).reason, /evidence file is missing/);
    assert.match(close().proofRevisions.deliveryReplayGap, /No retained passing browser replay/);
    writeFileSync(archive.path, trace);
    assert.match(recoveryChild(close()).reason, /file hash does not match/);
    assert.match(close().proofRevisions.deliveryReplayGap, /No retained passing browser replay/);
  } finally {
    writeFileSync(archive.path, bytes);
  }
  t.diagnostic('Recovery archive SHA-256: ' + archive.sha256);
});
