import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectAssetReferences } from './factory-ui/stores/asset-references.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { hydrateEvidence } from './factory-ui/stores/evidence.mjs';
import { prepareAttemptCommit, retainFlowEvidence } from './factory-ui/stores/flow-evidence.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { openIssueStore, openRecordStore } from './factory-ui/stores/providers.mjs';

function tempRoot(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'timey-attempt-journal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t) {
  const root = tempRoot(t);
  const options = { root, projectId: 'journal-fixture' };
  const artifacts = await openArtifactStore({ id: 'journal-artifacts', kind: 'files' }, options);
  const uploads = [];
  const write = artifacts.write.bind(artifacts);
  artifacts.write = async (ref, body) => {
    uploads.push(Buffer.from(body));
    await write(ref, body);
  };
  const coordinationArtifacts = await openArtifactStore({ id: 'coordination-artifacts', kind: 'files' }, options);
  const providerOptions = { ...options, artifacts: coordinationArtifacts };
  const records = await openRecordStore({ id: 'coordination', kind: 'files' }, providerOptions);
  const issues = await openIssueStore({ id: 'issues', kind: 'files' }, providerOptions);
  const connect = (root, runnerId) =>
    createProjectStores({ ...options, root, runnerId, records, artifacts, issueStores: { issues } });
  const stores = connect(root, 'original-runner');
  const issue = { id: 'journal-fixture' };
  const block = { id: 'investigate', kind: 'investigate', attempts: [], after: [] };
  await stores.importIssue({
    id: issue.id,
    number: 1,
    storeId: issues.id,
    operationId: 'import-fixture',
    report: `---\nid: ${issue.id}\ntitle: Attempt journal\nstate: backlog\n---\n`,
    flow: { version: 1, issueId: issue.id, revision: 1, blocks: [block] },
  });
  const { owner } = await stores.beginAttempt({
    issueId: issue.id,
    blockId: block.id,
    attempt: { id: 'attempt-fixture' },
    expectedRevision: 1,
    operationId: 'start-fixture',
  });
  const path = stores.openJournal(owner).path;
  const flows = { service: { root, projectStores: stores }, active: new Map(), changeAttempt() {} };
  return { stores, connect, records, artifacts, uploads, owner, issue, block, path, flows };
}

function record(fixture, text) {
  fixture.stores.recordProgress(fixture.owner, { kind: 'output', text });
}

async function recordMultiFlush(fixture) {
  record(fixture, 'First flush α.\n'.repeat(128));
  await fixture.stores.flushProgress(fixture.owner);
  record(fixture, 'Second flush 👋.\n'.repeat(256));
  const prefix = await fixture.stores.flushProgress(fixture.owner);
  record(fixture, 'Unflushed tail 終.\n'.repeat(64));
  const journal = readFileSync(fixture.path);
  return { journal, tail: journal.subarray(prefix.bytes) };
}

async function finish(fixture, outcome) {
  return fixture.stores.finishAttempt(fixture.owner, { result: outcome, operationId: 'finish-fixture' });
}

const uploadedBytes = (fixture) => fixture.uploads.reduce((sum, body) => sum + body.length, 0);
const evidenceKey = (fixture) => 'evidence/' + fixture.issue.id;
const progressKey = (fixture) => `progress/${fixture.issue.id}/${fixture.owner.attemptId}`;

async function download(t, fixture, evidence) {
  rmSync(fixture.path);
  const manifest = (await fixture.records.get(evidenceKey(fixture))).value;
  const reader = fixture.connect(tempRoot(t), 'reader');
  const hydrated = await hydrateEvidence({
    manifest,
    artifacts: await reader.issueArtifacts(fixture.issue.id),
    directory: join(reader.root, 'retained'),
  });
  assert.deepEqual(hydrated.gaps, []);
  return hydrated.read(evidence.path, evidence.sha256);
}

void test('multi-flush finalization uploads only the tail and retains a byte-exact whole journal', async (t) => {
  const baseline = await fixture(t);
  const before = await recordMultiFlush(baseline);
  const evidence = {
    path: baseline.path,
    sha256: createHash('sha256').update(before.journal).digest('hex'),
    label: 'Full shared attempt log',
  };
  const oldOutcome = { status: 'completed', evidence: [evidence] };
  // The previous finalizer retained the whole file before the final progress flush.
  assert.deepEqual(
    await retainFlowEvidence(baseline.stores, baseline.issue.id, oldOutcome, 'legacy', baseline.owner),
    []
  );
  await finish(baseline, oldOutcome);
  assert.deepEqual(baseline.uploads.slice(2), [before.journal, before.tail]);
  assert.equal(uploadedBytes(baseline), before.journal.length * 2);
  assert.deepEqual(await download(t, baseline, evidence), before.journal);

  const candidate = await fixture(t);
  const after = await recordMultiFlush(candidate);
  const { flows, issue, owner, block, records } = candidate;
  const outcome = { status: 'completed' };
  await prepareAttemptCommit(flows, issue, owner, outcome, block);
  const [retained] = outcome.evidence;
  assert.deepEqual(candidate.uploads.slice(2), [after.tail]);
  assert.equal(uploadedBytes(candidate), after.journal.length);
  assert.equal(before.journal.length, after.journal.length);
  const manifest = await records.get(evidenceKey(candidate));
  await prepareAttemptCommit(flows, issue, owner, outcome, block);
  assert.deepEqual(await records.get(manifest.key), manifest);
  const finished = await finish(candidate, outcome);
  assert.deepEqual(await finish(candidate, outcome), finished);
  assert.equal(candidate.uploads.length, 3);

  const progress = await records.get(progressKey(candidate));
  await records.commit({
    operationId: 'clear-progress-row',
    expected: [{ key: progress.key, revision: progress.revision }],
    writes: [{ key: progress.key, value: null }],
  });
  const retainedAssets = await collectAssetReferences(candidate.stores);
  const evidenceAssets = [...retainedAssets.values()]
    .filter(({ owner }) => owner[0] === 'record' && owner[1] === manifest.key)
    .map(({ object }) => object.sha256);
  assert.deepEqual(evidenceAssets.sort(), progress.value.chunks.map(({ artifact }) => artifact.sha256).sort());
  assert.deepEqual(await download(t, candidate, retained), after.journal);
  t.diagnostic(
    JSON.stringify({
      baselineUploadedBodyBytes: uploadedBytes(baseline),
      candidateUploadedBodyBytes: uploadedBytes(candidate),
      finalizedTailBytes: after.tail.length,
      journalBytes: after.journal.length,
      afterFinalizationReplayUploads: candidate.uploads.length,
      retainedChunkOwners: evidenceAssets.length,
    })
  );
});

void test('an interrupted attempt keeps its flushed journal available on the recovery runner', async (t) => {
  const interrupted = await fixture(t);
  const { journal, tail } = await recordMultiFlush(interrupted);
  const { owner, issue } = interrupted;
  const recovery = interrupted.connect(tempRoot(t), 'recovery-runner');
  const recovered = await recovery.recoverAttempt({
    issueId: issue.id,
    attemptId: owner.attemptId,
    runnerId: owner.runnerId,
    ownerToken: owner.token,
    operationId: 'recover-interrupted-attempt',
    reason: 'The original runner stopped before finalization.',
    confirmed: true,
  });
  assert.equal(recovered.blocks[0].attempts[0].status, 'uncertain');
  const saved = await recovery.records.get(progressKey(interrupted));
  const artifacts = await recovery.issueArtifacts(issue.id);
  const chunks = await Promise.all(saved.value.chunks.map(({ artifact }) => artifacts.get(artifact)));
  assert.deepEqual(Buffer.concat(chunks), journal.subarray(0, journal.length - tail.length));
  assert.equal(interrupted.uploads.length, 2);
  await assert.rejects(finish(interrupted, { status: 'completed' }), { code: 'STORE_NOT_OWNER' });
});

void test('a same-length rewrite of flushed progress falls back to verified whole-log evidence', async (t) => {
  const fixtureRun = await fixture(t);
  record(fixtureRun, 'Original prefix.');
  await fixtureRun.stores.flushProgress(fixtureRun.owner);
  const changed = Buffer.from(readFileSync(fixtureRun.path, 'utf8').replace('Original', 'Modified'));
  writeFileSync(fixtureRun.path, changed);
  const { flows, issue, owner, block } = fixtureRun;
  const outcome = { status: 'completed' };
  await prepareAttemptCommit(flows, issue, owner, outcome, block);
  await finish(fixtureRun, outcome);
  assert.deepEqual(fixtureRun.uploads.slice(1), [changed]);
  assert.deepEqual(await download(t, fixtureRun, outcome.evidence[0]), changed);
});

void test('finalization waits for an in-flight flush and retains progress appended during its upload', async (t) => {
  const running = await fixture(t);
  const uploadStarted = Promise.withResolvers();
  const resumeUpload = Promise.withResolvers();
  const write = running.artifacts.write.bind(running.artifacts);
  running.artifacts.write = async (ref, body) => {
    uploadStarted.resolve();
    await resumeUpload.promise;
    return write(ref, body);
  };
  record(running, 'Before the in-flight flush.');
  const prefix = readFileSync(running.path);
  const flushing = running.stores.flushProgress(running.owner);
  await uploadStarted.promise;
  record(running, 'Appended during the upload.');
  const journal = readFileSync(running.path);
  const { flows, issue, owner, block } = running;
  const outcome = { status: 'completed' };
  const preparing = prepareAttemptCommit(flows, issue, owner, outcome, block);
  assert.equal(await running.records.get(evidenceKey(running)), null);
  resumeUpload.resolve();
  await Promise.all([flushing, preparing]);
  await finish(running, outcome);
  assert.deepEqual(running.uploads, [prefix, journal.subarray(prefix.length)]);
  assert.deepEqual(await download(t, running, outcome.evidence[0]), journal);
});

for (const log of ['✔ passed tests/startup.test.mjs', 'passed startup.test.mjs', 'passed startup.log']) {
  test(`inline output leaves passed verification complete without file lookups: ${log}`, async (t) => {
    const f = await fixture(t);
    const directory = join(f.stores.root, '.issues');
    const report = join(directory, 'startup.json');
    writeFileSync(report, JSON.stringify({ checks: [{ log }] }));
    const outcome = {
      status: 'completed',
      result: { verification: { status: 'passed' } },
      evidence: [{ path: report }],
    };
    const lookup = t.mock.method(fs, 'realpath');
    syncBuiltinESMExports();
    try {
      await prepareAttemptCommit(f.flows, f.issue, f.owner, outcome, f.block);
    } finally {
      lookup.mock.restore();
      syncBuiltinESMExports();
    }
    const paths = lookup.mock.calls.map((call) => call.arguments[0]);
    assert.ok(paths.includes(report));
    const manifest = (await f.records.get(evidenceKey(f))).value;
    assert.deepEqual(
      {
        lookups: paths.filter((path) => path === join(directory, log)).length,
        gaps: manifest.gaps.length,
        status: outcome.status,
        verification: outcome.result.verification.status,
      },
      { lookups: 0, gaps: 0, status: 'completed', verification: 'passed' }
    );
  });
}

test('inline verification logs leave a passed attempt complete while missing or changed proof blocks it', async (t) => {
  const f = await fixture(t);
  const directory = join(f.stores.root, '.issues');
  const report = join(directory, 'startup.json');
  const absolute = join(directory, 'absolute output.log');
  const declared = join(directory, 'passed startup.test.mjs');
  const relative = join(directory, 'build output.log');
  const attachment = join(directory, 'attachment');
  const sha256 = createHash('sha256').update('original').digest('hex');
  writeFileSync(relative, 'relative');
  writeFileSync(declared, 'explicit');
  writeFileSync(absolute, 'absolute');
  writeFileSync(attachment, 'original');
  const proof = {
    before: { log: '(node:123) ExperimentalWarning: SQLite\n✔ startup passed\n' },
    checks: [
      { log: '✔ all tests passed' },
      { log: 'build output.log' },
      { log: absolute },
      { log: { path: 'passed startup.test.mjs' } },
      { log: { text: 'missing.log' } },
    ],
    attachments: [{ path: 'attachment', sha256 }],
  };
  const verify = async () => {
    writeFileSync(report, JSON.stringify(proof));
    const outcome = {
      status: 'completed',
      result: { verification: { status: 'passed' } },
      evidence: [{ path: report }],
    };
    await prepareAttemptCommit(f.flows, f.issue, f.owner, outcome, f.block);
    return outcome;
  };
  assert.equal((await verify()).status, 'completed');
  const manifest = (await f.records.get(evidenceKey(f))).value;
  assert.deepEqual(manifest.gaps, []);
  assert.deepEqual(
    manifest.files.map((file) => file.path).sort(),
    [report, relative, absolute, declared, attachment].sort()
  );

  proof.checks.push({ log: 'missing.log' }, { log: { path: 'missing report.txt' } });
  writeFileSync(attachment, 'changed');
  const blocked = await verify();
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(
    blocked.evidenceGaps.map(({ path, reason }) => [path, reason]),
    [
      [attachment, 'digest-mismatch'],
      [join(directory, 'missing report.txt'), 'missing'],
      [join(directory, 'missing.log'), 'missing'],
    ]
  );
});
