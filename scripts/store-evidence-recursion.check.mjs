import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { collectEvidence } from './factory-ui/stores/evidence.mjs';

test('a partial initial evidence batch still visits references discovered from its final JSON document', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'timey-evidence-recursion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, '.issues/evidence');
  await mkdir(directory, { recursive: true });
  const log = join(directory, 'nested.log');
  const summary = join(directory, 'summary.json');
  const bytes = Buffer.from('deep proof');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(log, bytes);
  await writeFile(summary, JSON.stringify({ proof: { path: log, sha256 } }));
  const artifacts = await openArtifactStore({ id: 'proofs', kind: 'files' }, { root, projectId: 'nested-proof' });
  const manifest = await collectEvidence({ root, artifacts, flow: { evidence: [{ path: summary }] } });
  assert.equal(manifest.files.length, 2);
  assert.ok(manifest.files.some((file) => file.path === log && file.sha256 === sha256));
});

test('Work retains the source issue history without copying the evidence it describes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'timey-source-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, '.issues/evidence');
  await mkdir(directory, { recursive: true });
  const historicalLog = join(directory, 'ancestor.log');
  const source = join(directory, 'source-issue.json');
  const currentLog = join(directory, 'current.log');
  const currentProof = join(directory, 'current-proof.json');
  await writeFile(historicalLog, 'Inherited issue output');
  await writeFile(currentLog, 'Current issue output');
  const history = JSON.stringify({ issueId: 'earlier-issue', attempts: [{ evidence: [{ path: historicalLog }] }] });
  const sha256 = createHash('sha256').update(history).digest('hex');
  await writeFile(source, history);
  await writeFile(currentProof, JSON.stringify({ log: currentLog }));
  const artifacts = await openArtifactStore({ id: 'proofs', kind: 'files' }, { root, projectId: 'source-proof' });
  const manifest = await collectEvidence({
    root,
    artifacts,
    flow: { evidence: [{ key: 'sourceIssue', path: source, sha256 }, { path: currentProof }] },
  });
  assert.deepEqual(manifest.files.map(({ path }) => path).sort(), [currentLog, currentProof, source].sort());
  assert.deepEqual(manifest.gaps, []);
});

test('a Retro retains each evidence path while storing identical file contents once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'timey-retro-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, '.issues/evidence');
  await mkdir(directory, { recursive: true });
  const paths = ['original.log', 'close-copy.log', 'retro-copy.log'].map((name) => join(directory, name));
  await Promise.all(paths.map((path) => writeFile(path, 'Same reporter output.')));
  const artifacts = await openArtifactStore({ id: 'proofs', kind: 'files' }, { root, projectId: 'retro-proof' });
  const put = t.mock.method(artifacts, 'put');
  const manifest = await collectEvidence({ root, artifacts, flow: { evidence: paths.map((path) => ({ path })) } });
  assert.deepEqual(manifest.files.map(({ path }) => path).sort(), paths.sort());
  assert.equal(new Set(manifest.files.map(({ ref }) => ref.sha256)).size, 1);
  assert.equal(put.mock.callCount(), 1);
});

test('Close stores archived attachments without following expired fixture paths again', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'timey-close-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, '.issues/evidence');
  await mkdir(directory, { recursive: true });
  const record = join(directory, 'merged-delivery.json');
  const expired = {
    path: join(directory, 'removed', 'fixture.log'),
    sha256: createHash('sha256').update('log').digest('hex'),
  };
  const bytes = JSON.stringify({ log: expired });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(directory, 'receipt.json'), bytes);
  await writeFile(
    record,
    JSON.stringify({
      kind: 'close-delivery',
      version: 1,
      evidence: [expired],
      attachments: [{ path: 'receipt.json', sha256 }],
    })
  );
  const artifacts = await openArtifactStore({ id: 'proofs', kind: 'files' }, { root, projectId: 'close-proof' });
  const manifest = await collectEvidence({ root, artifacts, flow: { evidence: [{ path: record }] } });
  assert.deepEqual(
    manifest.files.map(({ path }) => path),
    [record, join(directory, 'receipt.json')]
  );
  assert.deepEqual(manifest.gaps, []);
});

test('Merge stages matching S3 bytes and retries failed or changed files at confirmation', async (t) => {
  const { stageMergeEvidence } = await import('./factory-ui/stores/flow-evidence.mjs');
  const root = await mkdtemp(join(tmpdir(), 'merge-staging-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.issues'));
  const evidence = ['same', 'retry', 'changed'].map((name) => ({ path: join(root, '.issues', name) }));
  const owner = { issueId: 'issue', attemptId: 'merge' };
  const active = { attemptId: 'merge' };
  const sent = [];
  const artifacts = {
    kind: 's3',
    id: 'proofs',
    async put({ body }) {
      const text = body.toString();
      const fail = text === 'retry' && !sent.includes(text);
      sent.push(text);
      if (fail) throw Error('transient');
      return { storeId: this.id, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') };
    },
  };
  const stores = { root, issueArtifacts: async () => artifacts };
  for (const file of evidence) {
    await writeFile(file.path, file.path.split('/').at(-1));
    await stageMergeEvidence(stores, active, owner, [file]);
  }
  await writeFile(evidence[2].path, 'updated');
  const manifest = await collectEvidence({
    root,
    artifacts,
    flow: { evidence },
    previousFiles: active.evidenceStage.files,
  });
  assert.equal(manifest.files.length, 3);
  assert.deepEqual(sent.sort(), ['changed', 'retry', 'retry', 'same', 'updated']);
});
