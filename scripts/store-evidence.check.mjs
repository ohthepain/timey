import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { retainFlowEvidence } from './factory-ui/stores/flow-evidence.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';
import {
  collectEvidence,
  hydrateEvidence,
  evidencePath,
  registerEvidenceResolver,
} from './factory-ui/stores/evidence.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'timey-evidence-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const issueRoot = join(root, '.issues/evidence');
  await mkdir(issueRoot, { recursive: true });
  const artifactDirectory = join(root, 'artifact-bytes');
  const artifacts = await openArtifactStore(
    { id: 'proofs', kind: 'files', directory: artifactDirectory },
    { root, projectId: 'proof-tests' }
  );
  return { root, issueRoot, artifacts, artifactDirectory };
}

test('portable nested proof preserves original JSON bytes and resolves relative logs after source removal', async (t) => {
  const f = await fixture(t);
  const log = join(f.issueRoot, 'command.log');
  const unhashed = join(f.issueRoot, 'direct-unhashed.log');
  const summary = join(f.issueRoot, 'summary.json');
  const logBytes = Buffer.from('start\nordered tool outcome\nfinish\n');
  await writeFile(log, logBytes);
  await writeFile(unhashed, 'Direct command output without a previously recorded digest.');
  const summaryBytes = Buffer.from(
    '{ "proof": { "path": "command.log", "sha256": "' + sha(logBytes) + '" }, "files": ["command.log"] }\n'
  );
  await writeFile(summary, summaryBytes);
  const flow = {
    blocks: [
      {
        attempts: [
          {
            evidence: [
              { path: summary, sha256: sha(summaryBytes) },
              { path: unhashed, key: 'log' },
            ],
            result: { supportingProof: [{ path: log, sha256: sha(logBytes) }] },
          },
        ],
      },
    ],
  };
  const originalFlow = JSON.stringify(flow);
  const manifest = await collectEvidence({ root: f.root, flow, artifacts: f.artifacts });
  assert.equal(manifest.files.length, 3);
  assert.deepEqual(manifest.gaps, []);
  assert.equal(JSON.stringify(flow), originalFlow);
  assert.deepEqual(await readFile(summary), summaryBytes);
  await rm(f.issueRoot, { recursive: true });
  const hydrated = await hydrateEvidence({
    manifest,
    artifacts: f.artifacts,
    directory: join(f.root, 'receiving/.issues/proofs'),
  });
  assert.deepEqual(hydrated.read(summary, sha(summaryBytes)), summaryBytes);
  assert.deepEqual(hydrated.read('command.log', sha(logBytes), summary), logBytes);
  const unregister = registerEvidenceResolver(f.root, hydrated);
  assert.equal(evidencePath(f.root, summary, sha(summaryBytes)), hydrated.resolve(summary, sha(summaryBytes)));
  unregister();
  assert.equal(evidencePath(f.root, summary, sha(summaryBytes)), summary);
  await writeFile(hydrated.resolve(log, sha(logBytes)), 'tampered');
  assert.throws(
    () => hydrated.resolve(log, sha(logBytes)),
    (error) => error.code === 'STORE_EVIDENCE_GAP'
  );
});

test('evidence gaps reject missing, changed, symbolic-link, and outside-root references without reading secrets', async (t) => {
  const f = await fixture(t);
  const changed = join(f.issueRoot, 'changed.log');
  const outside = join(f.root, '.env');
  const symbolic = join(f.issueRoot, 'escape.log');
  await writeFile(changed, 'changed');
  await writeFile(outside, 'PRIVATE_TEST_VALUE=never-upload');
  await symlink(outside, symbolic);
  const flow = {
    evidence: [
      { path: changed, sha256: sha('original') },
      { path: join(f.issueRoot, 'missing.log'), sha256: sha('missing') },
      { path: outside, sha256: sha('PRIVATE_TEST_VALUE=never-upload') },
      { path: symbolic, sha256: sha('PRIVATE_TEST_VALUE=never-upload') },
    ],
  };
  const manifest = await collectEvidence({ root: f.root, flow, artifacts: f.artifacts });
  assert.equal(manifest.files.length, 0);
  assert.equal(manifest.gaps.length, 4);
  assert.ok(manifest.gaps.some((gap) => gap.reason === 'digest-mismatch'));
  assert.deepEqual(await f.artifacts.list(), []);
});

test('missing or corrupt remote artifact remains a visible gap with no local-path fallback', async (t) => {
  const f = await fixture(t);
  const proof = join(f.issueRoot, 'proof.log');
  await writeFile(proof, 'verified');
  const manifest = await collectEvidence({
    root: f.root,
    flow: { evidence: [{ path: proof, sha256: sha('verified') }] },
    artifacts: f.artifacts,
  });
  const [file] = manifest.files;
  await writeFile(join(f.artifactDirectory, 'proof-tests', file.sha256), 'corrupt');
  const hydrated = await hydrateEvidence({ manifest, artifacts: f.artifacts, directory: join(f.root, 'received') });
  assert.equal(hydrated.gaps.length, 1);
  assert.throws(
    () => hydrated.resolve(proof, file.sha256),
    (error) => error.code === 'STORE_EVIDENCE_GAP'
  );
});

test('republishing retained nested S3 evidence writes only newly changed content', async (t) => {
  const { root, issueRoot } = await fixture(t);
  const objects = new Map();
  const traffic = { puts: 0, gets: 0, sent: 0, received: 0 };
  const options = { root, projectId: 's3-evidence-before-after' };
  const artifacts = await openArtifactStore(
    { id: 's3', kind: 's3', bucket: 'disposable-fixture', region: 'us-east-1' },
    {
      ...options,
      s3Client: {
        async send({ constructor, input }) {
          if (constructor.name === 'HeadObjectCommand') {
            assert.equal(input.ChecksumMode, 'ENABLED');
            const bytes = objects.get(input.Key);
            if (!bytes) throw Object.assign(Error('Missing object'), { name: 'NotFound' });
            return { ContentLength: bytes.length, ChecksumSHA256: Buffer.from(sha(bytes), 'hex').toString('base64') };
          }
          if (constructor.name === 'PutObjectCommand') {
            traffic.puts++;
            traffic.sent += input.Body.length;
            if (objects.has(input.Key))
              throw Object.assign(Error('Object exists'), { $metadata: { httpStatusCode: 412 } });
            objects.set(input.Key, input.Body);
            return {};
          }
          assert.equal(constructor.name, 'GetObjectCommand');
          const bytes = objects.get(input.Key);
          assert.ok(bytes);
          traffic.gets++;
          traffic.received += bytes.length;
          return { Body: { transformToByteArray: async () => bytes } };
        },
      },
    }
  );
  const records = await openRecordStore({ id: 'metadata', kind: 'files' }, options);
  const coordination = createCoordination(records);
  const stores = { root, coordination, issueArtifacts: async () => artifacts };
  const ref = join(issueRoot, 'proof.json');
  const logs = [join(issueRoot, 'transcript.log'), join(issueRoot, 'commands.log')];
  const bodies = [Buffer.alloc(8 * 1024 * 1024, 97), Buffer.alloc(16 * 1024 * 1024, 98)];
  await Promise.all(logs.map((log, index) => writeFile(log, bodies[index])));
  await writeFile(ref, JSON.stringify({ files: logs }));
  const flow = { evidence: [{ path: ref, sha256: sha(await readFile(ref)) }] };
  const retain = (attempt) => retainFlowEvidence(stores, 's3-evidence', flow, attempt);
  assert.deepEqual(await retain('initial'), []);
  const key = 'evidence/s3-evidence';
  const initial = await coordination.get(key);
  const copied = join(issueRoot, 'copied-transcript.log');
  await writeFile(copied, bodies[0]);
  const beforeCopy = { ...traffic };
  const copyManifest = await collectEvidence({ root, artifacts, flow: { evidence: [{ path: copied }] } });
  assert.equal(copyManifest.files[0]?.sha256, sha(bodies[0]));
  assert.deepEqual(traffic, beforeCopy, 'An exact S3 checksum reuses retained bytes without a read or upload.');
  assert.equal(initial.value.files.length, 3);
  assert.equal(traffic.puts, 3);
  assert.equal(traffic.gets, 0);
  const baseline = { ...traffic };

  for (let attempt = 0; attempt < 5; attempt++) assert.deepEqual(await retain('replay-' + attempt), []);
  assert.deepEqual(await coordination.get(key), initial);
  const repeats = Object.fromEntries(Object.entries(traffic).map(([field, value]) => [field, value - baseline[field]]));
  t.diagnostic('Repeated evidence S3 traffic ' + JSON.stringify(repeats));
  assert.deepEqual(repeats, { puts: 0, gets: 0, sent: 0, received: 0 });

  const changed = Buffer.from('new proof');
  await writeFile(logs[0], changed);
  assert.deepEqual(await retain('changed'), []);
  const updated = (await coordination.get(key)).value;
  assert.equal(updated.files.length, 4);
  assert.equal(traffic.puts, 4);
  assert.equal(traffic.gets, 0);
  assert.equal(traffic.sent - baseline.sent, changed.length);

  await rm(logs[1]);
  const gaps = await retain('missing');
  assert.equal(gaps[0].reason, 'missing');
  assert.equal(gaps[0].path, logs[1]);
  assert.equal(traffic.puts, 4);
  const readback = await hydrateEvidence({ manifest: updated, artifacts, directory: join(root, 'receiving') });
  assert.deepEqual(readback.gaps, []);
  assert.deepEqual(readback.read(logs[0], sha(changed)), changed);
  assert.deepEqual(readback.read(logs[1], sha(bodies[1])), bodies[1]);
});

function mainProject() {
  if (process.env.TIMEY_STORE_REAL_ISSUE_ROOT) return process.env.TIMEY_STORE_REAL_ISSUE_ROOT;
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  }).trim();
  return dirname(common);
}

test('real merged issue 193 copies its complete proof graph without altering report, flow, or hashed summaries', async (t) => {
  const sourceRoot = mainProject();
  const id = '20261121T175626340-4f536bc22ad8b97d';
  const source = join(sourceRoot, '.issues/flows', id, 'flow.json');
  if (!existsSync(source)) return t.skip('The user-authorized real issue fixture is unavailable in this checkout.');
  const f = await fixture(t);
  const flowBytes = await readFile(source);
  const flow = JSON.parse(flowBytes);
  const reportPath = ['.issues', '.issues/closed', '.issues/archive']
    .map((location) => join(sourceRoot, location, id + '.md'))
    .find(existsSync);
  assert.ok(reportPath);
  const report = await readFile(reportPath);
  await writeFile(join(f.root, 'original-report.md'), report);
  await writeFile(join(f.root, 'original-flow.json'), flowBytes);
  const manifest = await collectEvidence({
    root: sourceRoot,
    flow,
    originId: 'real-issue-193',
    artifacts: f.artifacts,
  });
  assert.ok(manifest.files.length >= 638, `Expected the complete retained graph; imported ${manifest.files.length}.`);
  const direct = [...flow.blocks, ...(flow.retiredBlocks || [])]
    .flatMap((block) => block.attempts)
    .flatMap((attempt) => attempt.evidence || []);
  for (const proof of direct)
    assert.ok(
      manifest.files.some((file) => file.path === proof.path && (!proof.sha256 || file.sha256 === proof.sha256)),
      'Every directly retained proof reference must transfer.'
    );
  const hydrated = await hydrateEvidence({
    manifest,
    artifacts: f.artifacts,
    directory: join(f.root, 'another-runner/.issues/proofs'),
  });
  assert.equal(
    hydrated.gaps.length,
    manifest.gaps.length,
    'Hydration must retain original historical gaps without adding missing uploads.'
  );
  for (const file of manifest.files) assert.equal(sha(hydrated.read(file.path, file.sha256)), file.sha256);
  assert.deepEqual(await readFile(source), flowBytes);
  assert.deepEqual(await readFile(reportPath), report);
  const merged = flow.blocks.find((block) => block.kind === 'merge');
  assert.equal(merged.attempts.at(-1).status, 'completed');
  if (process.env.TIMEY_STORE_EVIDENCE_REPORT)
    await writeFile(
      process.env.TIMEY_STORE_EVIDENCE_REPORT,
      JSON.stringify(
        {
          sourceFlowSha256: sha(flowBytes),
          sourceReportSha256: sha(report),
          directReferences: direct.length,
          transferredFiles: manifest.files.length,
          retainedGaps: manifest.gaps.length,
          manifest,
        },
        null,
        2
      )
    );
  t.diagnostic(
    `Read-only issue 193 transfer verified ${manifest.files.length} immutable proof files and retained ${manifest.gaps.length} historical gaps.`
  );
});

test(
  'concurrent evidence saves share upload capacity and retain every file after failed uploads',
  { timeout: 10000 },
  async (t) => {
    const { root, issueRoot, artifacts } = await fixture(t);
    const evidence = await Promise.all(
      Array.from({ length: 24 }, async (_, index) => {
        const path = join(issueRoot, index + '.log');
        const bytes = Buffer.from('entry ' + index);
        await writeFile(path, bytes);
        return { path, sha256: sha(bytes) };
      })
    );
    const save = (files) => collectEvidence({ root, artifacts, flow: { evidence: files } });
    const put = artifacts.put.bind(artifacts);
    let active = 0;
    let peak = 0;
    let unavailable = true;
    artifacts.put = async (input) => {
      if (unavailable) throw Error('offline');
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return await put(input);
      } finally {
        active--;
      }
    };
    for (const file of evidence.slice(0, 4)) await assert.rejects(save([file]), /offline/);
    unavailable = false;
    const manifests = await Promise.all([save(evidence.slice(0, 12)), save(evidence.slice(12))]);
    assert.ok(peak <= 4, 'Peak concurrent uploads: ' + peak);
    assert.deepEqual(
      manifests.flatMap((m) => m.gaps),
      []
    );
    assert.deepEqual(
      manifests.flatMap((m) => m.files.map((file) => file.ref.sha256)).sort(),
      evidence.map((file) => file.sha256).sort()
    );
  }
);
