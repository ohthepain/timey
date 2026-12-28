import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, mockS3 } from './store-deletion-fixture.mjs';
import { gitFixture } from './git-fixture.mjs';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { committedChild, seedContribution } from './group-contribution-fixture.mjs';
import {
  inspectContribution,
  preserveContribution,
  readContributionFile,
  restoreContribution,
  verifyContribution,
} from './factory-ui/group-contribution.mjs';
import { collectS3Uploads } from './factory-ui/stores/asset-cleanup.mjs';
import { backfillRetentionIndex } from './factory-ui/stores/reference-backfill.mjs';
import { references } from './factory-ui/stores/providers/records.mjs';
import { digest } from './factory-ui/common.mjs';

function createFlows(root, projectStores) {
  return { service: { root, projectStores, lifecycleTasks: new Map(), lifecycleRuns: {}, store: { runs: [] } } };
}
function baseline(f) {
  writeFileSync(join(f.root, '.gitignore'), '.issues/\n*.log\n');
  f.git('add', '.gitignore');
  f.git('commit', '-qm', 'Source base');
}

test('Inspection refuses uncommitted or missing proof and detects changed evidence before rewind', async (t) => {
  const f = gitFixture(t, 'group-review-');
  baseline(f);
  const flows = createFlows(f.root);
  const { issue, flow } = committedChild(flows, 'child');
  const inspect = () => inspectContribution(flows, issue, flow);
  const inspection = await inspect();
  assert.deepEqual(inspection.blockers, []);
  const { worktree } = inspection;
  writeFileSync(join(worktree, '.issues/evidence/run.log'), 'edited');
  await assert.rejects(
    preserveContribution(flows, issue, flow, inspection, 'review'),
    /Evidence or conversation changed/
  );
  writeFileSync(join(worktree, 'new.txt'), 'new');
  writeFileSync(join(worktree, 'staged.txt'), 'staged');
  f.git('-C', worktree, 'add', 'staged.txt');
  writeFileSync(join(worktree, 'child.txt'), 'edited');
  assert.equal((await inspect()).changes.length, 3);
  flow.blocks[0].attempts[0].log = join(worktree, 'missing.log');
  assert.match((await inspect()).blockers.join(' '), /missing.log/);
  assert.equal(f.git('-C', worktree, 'rev-parse', 'HEAD'), inspection.head);
});

async function retainChild(f, flows, id) {
  await f.add(id);
  const { issue, flow } = committedChild(flows, id);
  const path = flow.blocks[0].attempts[0].log;
  const body = readFileSync(path);
  const chunks = [];
  for (const [from, to] of [
    [0, 4],
    [4, body.length],
  ]) {
    chunks.push({ from, to, artifact: await f.physical.put({ body: body.subarray(from, to) }) });
  }
  const file = { path, sha256: digest(body), bytes: body.length, chunks };
  await f.project.coordination.commit(
    'log-' + id,
    [{ key: 'evidence/' + id, revision: null }],
    [{ key: 'evidence/' + id, value: { files: [file] } }]
  );
  const directory = join(f.root, '.issues/conversations', id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'messages.jsonl'), JSON.stringify({ id, body: 'prior failure' }));
  for (const root of [f.root, flow.workspace.checkout]) writeFileSync(join(root, 'unrelated.log'), 'inherited');
  const inspection = await inspectContribution(flows, issue, flow);
  assert.deepEqual(inspection.blockers, []);
  const manifest = await preserveContribution(flows, issue, flow, inspection, 'preserve');
  assert.equal(manifest.evidence.files.length, 2);
  assert.equal(manifest.evidence.files.find((entry) => entry.path === path).chunks.length, 2);
  return manifest;
}

async function writeOwner(records, id, manifests) {
  const key = id === 'preservation' ? 'group-contributions/' + id + '/operation' : 'flows/' + id;
  const operationId = 'save-' + id;
  const value =
    id === 'preservation' ? { contributions: manifests } : { issueId: id, preservedContributions: manifests };

  const saved = await records.commit({
    operationId,
    expected: [{ key, revision: null }],
    writes: [{ key, value }],
  });
  return async () => {
    await records.removeRecords({
      operationId: 'remove-' + id,
      expected: [{ key, revision: saved.records[0].revision }],
    });
    const prior = (await records.retainedPayloads()).receipts.find((entry) => entry.id === operationId);
    await records.retireReceipts({
      operationId: 'retire-' + id,
      issueId: id,
      deletionId: 'delete-' + id,
      receipts: [{ id: prior.id, identity: prior.identity, inputDigest: prior.inputDigest }],
    });
  };
}

async function sweep(f, peer, manifests, phase) {
  const registry = f.project.assetUploadRegistry();
  const control = await f.physical.put({ body: phase });
  for (const ref of [control, ...references(manifests)])
    await registry.registerArtifactUpload(await f.physical.describeUpload(ref), { released: true });
  const removed = await collectS3Uploads(f.project, registry, { now: Date.now() + 60 * 60 * 1000 });
  assert.ok(removed > 0, phase);
  assert.equal(await f.physical.inspect(control), null);
  if (phase === 'final') return;
  for (const manifest of manifests) {
    const history = await verifyContribution(peer, manifest);
    assert.equal(history.messages[0].body, 'prior failure');
    const file = manifest.evidence.files.find((entry) => entry.chunks);
    assert.equal((await readContributionFile(peer, manifest, file.path)).toString(), 'Shared test log');
  }
  return { phase, removed, refs: references(manifests).length };
}

async function exerciseRetention(t, connectionString) {
  const f = await fixture(
    t,
    connectionString ? 'postgres' : 'files',
    {
      config: { bucket: 'disposable-fixture', region: 'us-east-1' },
      client: mockS3(),
      inlineLimit: connectionString ? 80000 : undefined,
    },
    connectionString
  );
  const registry = f.project.assetUploadRegistry();
  f.physical.registerUpload = (upload) => registry.registerArtifactUpload(upload);
  baseline(f);
  const other = gitFixture(t, 'group-peer-');
  other.git('fetch', '--no-tags', f.root, 'HEAD');
  other.git('checkout', '-q', 'FETCH_HEAD');
  mkdirSync(join(other.root, '.issues'), { recursive: true });
  const peer = createFlows(other.root, f.create(other.root, 'runner-b'));
  const flows = createFlows(f.root, f.project);
  const manifests = [];
  for (const id of ['first', 'second']) manifests.push(await retainChild(f, flows, id));
  if (connectionString) await backfillRetentionIndex(f.project);
  const phases = [];
  const check = async (phase) => phases.push(await sweep(f, peer, manifests, phase));
  const release = await writeOwner(f.records, 'preservation', manifests);
  await check('overlap');
  for (const manifest of manifests) {
    f.git('worktree', 'remove', '--force', manifest.worktree);
    f.git('branch', '-D', manifest.branch);
    assert.equal(f.git('rev-parse', manifest.ref), manifest.head);
    await f.del(manifest.id);
    await check('deleted-' + manifest.id);
  }
  const close = await writeOwner(f.records, 'master', manifests);
  await check('attachment');
  await release();
  await check('master-only');
  const [first] = manifests;
  const restored = await restoreContribution(peer, first, true);
  assert.equal(other.git('-C', restored.flow.workspace.checkout, 'rev-parse', 'HEAD^{tree}'), first.tree);
  const dispose = await writeOwner(f.records, 'restored', [first]);
  await check('restoring');
  await close();
  manifests.pop();
  await check('restored-only');
  await dispose();
  await sweep(f, peer, [first], 'final');
  for (const ref of references(first)) assert.equal(await f.physical.inspect(ref), null, ref.sha256);
  t.diagnostic(JSON.stringify({ first, phases }));
}
test('Scanned S3 cleanup retains each contribution through transfer and restoration', async (t) =>
  exerciseRetention(t));
test('Indexed S3 cleanup retains each contribution through transfer and restoration', async (t) => {
  const cleanup = [];
  t.after(() => cleanup.forEach((fn) => fn()));
  const output = gitFixture(t, 'group-pg-');
  await exerciseRetention(t, await postgresFixture(cleanup, output.root));
});

test('Local restore refuses new edits, changed evidence and incomplete bundles', async (t) => {
  const f = gitFixture(t, 'group-local-');
  baseline(f);
  const flows = createFlows(f.root);
  const manifest = await seedContribution(flows, 'local');
  const change = join(manifest.worktree, 'local.txt');
  writeFileSync(change, 'newer');
  await assert.rejects(restoreContribution(flows, manifest, false), /worktree changed/);
  assert.equal(readFileSync(change, 'utf8'), 'newer');
  const object = (ref) => join(f.root, '.issues/store-artifacts/grouping/local', ref.sha256);
  const file = manifest.evidence.files[0];
  writeFileSync(object(file.ref), 'corrupt');
  await assert.rejects(verifyContribution(flows, manifest), /corrupt retained evidence/);
  writeFileSync(object(manifest.checkpoint.artifact), 'corrupt');
  await assert.rejects(verifyContribution(flows, manifest), /digest|size|content|bytes/i);
});
