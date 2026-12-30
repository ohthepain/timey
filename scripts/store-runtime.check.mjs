import { controlServerAction } from './factory-ui/server-action.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { ensureIssueNumbers } from './factory-ui/issue-numbers.mjs';
import {
  cleanProjectAssetUploads,
  cleanReleasedIssueUploads,
  ensureProjectStores,
  closeProjectStores,
  hydrateProjectEvidence,
  openProjectEvidence,
  projectEvidenceManifest,
} from './factory-ui/stores/runtime.mjs';
import { readStoreConfig, writeStoreConfig } from './factory-ui/stores/config.mjs';
import { registeredProjectStores } from './factory-ui/stores/report-access.mjs';
import { readSnapshot } from './factory-ui/stores/snapshots.mjs';
import { evidencePath } from './factory-ui/stores/evidence.mjs';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { digest } from './factory-ui/common.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

function fixture(t, flow = null) {
  const f = gitFixture(t, 'store-runtime-');
  writeFileSync(join(f.root, 'source.txt'), 'Unchanged source.\n');
  f.git('add', 'source.txt');
  f.git('commit', '-qm', 'Runtime fixture');
  mkdirSync(join(f.root, '.issues/flows/20261122-runtime'), { recursive: true });
  const report =
    '---\nid: 20261122-runtime\ntitle: Preserve exact report\nstate: backlog\n---\n\nOriginal report bytes.\n';
  writeFileSync(join(f.root, '.issues/20261122-runtime.md'), report);
  writeFileSync(
    join(f.root, '.issues/issue-numbers.json'),
    JSON.stringify({ version: 1, next: 194, issues: { '20261122-runtime': 193 } })
  );
  if (flow)
    writeFileSync(join(f.root, '.issues/flows/20261122-runtime/flow.json'), JSON.stringify(flow, null, 2) + '\n');
  const service = {
    root: f.root,
    ownServer() {},
    flows: { active: new Map() },
    lifecycleTasks: new Map(),
    store: { runs: [] },
  };
  t.after(() => closeProjectStores(service));
  return { ...f, report, service };
}

void test(
  'cached display never refreshes on a timer; explicit refresh coalesces and authoritative reads wait',
  { timeout: 5_000 },
  async (t) => {
    const f = fixture(t);
    const stores = await ensureProjectStores(f.service, { fresh: true });
    const originalNow = Date.now;
    t.mock.method(Date, 'now', () => originalNow() + 86_400_000);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const get = stores.records.get.bind(stores.records);
    let reads = 0;
    stores.records.get = async (...args) => {
      reads++;
      entered.resolve();
      await release.promise;
      return get(...args);
    };
    t.after(() => release.resolve());
    assert.equal(await ensureProjectStores(f.service, { display: true }), stores);
    assert.equal(reads, 0, 'An old display snapshot does no remote work.');
    const explicit = ensureProjectStores(f.service, { display: true, fresh: true });
    await entered.promise;
    await Promise.all(Array.from({ length: 10 }, () => ensureProjectStores(f.service, { display: true })));
    assert.equal(reads, 1, 'Concurrent display polls share the held refresh.');
    let admitted = false;
    const admission = ensureProjectStores(f.service, { fresh: true }).then(() => {
      admitted = true;
    });
    await setImmediate();
    assert.equal(admitted, false, 'Authoritative admission cannot use the display cache.');
    assert.equal(readSnapshot(f.root).issues[0].report, f.report);
    release.resolve();
    await Promise.all([explicit, admission]);
    assert.equal(admitted, true);
    const before = reads;
    await ensureProjectStores(f.service, { display: true });
    assert.equal(reads, before, 'Polling within the refresh interval does no remote work.');
  }
);

void test('cached display preserves explicit refresh failure without background retries', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const originalNow = Date.now;
  t.mock.method(Date, 'now', () => originalNow() + 31_000);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  stores.records.get = async () => {
    entered.resolve();
    await release.promise;
    throw Object.assign(Error('Store unreachable'), { code: 'STORE_UNAVAILABLE' });
  };
  t.after(() => release.resolve());
  const rejection = assert.rejects(ensureProjectStores(f.service, { fresh: true }), /Store unreachable/);
  await entered.promise;
  release.resolve();
  await rejection;
  assert.equal(await ensureProjectStores(f.service, { display: true }), stores);
  assert.equal(f.service.storeStatus.unavailable, true);
  assert.equal(f.service.storeStatus.phase, 'unavailable');
  assert.match(f.service.storeStatus.warning, /read-only/);
  let retries = 0;
  stores.records.get = async () => {
    retries++;
    throw Error('Unexpected retry');
  };
  await Promise.all(Array.from({ length: 10 }, () => ensureProjectStores(f.service, { display: true })));
  assert.equal(retries, 0);
});

void test('authoritative admission upgrades an in-flight non-fresh initialization', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const get = stores.records.get.bind(stores.records);
  const refresh = stores.refresh.bind(stores);
  let refreshes = 0;
  stores.records.get = async (...args) => {
    entered.resolve();
    await release.promise;
    return get(...args);
  };
  stores.refresh = async (...args) => {
    refreshes++;
    return refresh(...args);
  };
  t.after(() => release.resolve());
  const initialization = ensureProjectStores(f.service);
  await entered.promise;
  const admission = ensureProjectStores(f.service, { fresh: true });
  release.resolve();
  await Promise.all([initialization, admission]);
  assert.equal(refreshes, 1, 'A non-fresh pending request cannot satisfy authoritative admission.');
});

void test('display without a confirmed snapshot waits for shared storage', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { fresh: true });
  rmSync(join(f.root, '.issues/store-runtime/snapshot.json'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const get = stores.records.get.bind(stores.records);
  stores.records.get = async (...args) => {
    entered.resolve();
    await release.promise;
    return get(...args);
  };
  t.after(() => release.resolve());
  let loaded = false;
  const display = ensureProjectStores(f.service, { display: true }).then(() => {
    loaded = true;
  });
  await entered.promise;
  await setImmediate();
  assert.equal(loaded, false);
  release.resolve();
  await display;
  assert.equal(readSnapshot(f.root).issues[0].report, f.report);
});

void test('non-fresh admission after pending initialization builds the complete initial snapshot', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { allowPending: true });
  assert.equal(readSnapshot(f.root), null);
  assert.equal(await ensureProjectStores(f.service), stores);
  assert.equal(readSnapshot(f.root)?.issues[0].report, f.report);
});

void test('non-fresh admission upgrades a pending initialization that has no display snapshot', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { allowPending: true });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const get = stores.records.get.bind(stores.records);
  stores.records.get = async (...args) => {
    entered.resolve();
    await release.promise;
    return get(...args);
  };
  t.after(() => release.resolve());
  const pending = ensureProjectStores(f.service, { allowPending: true });
  await entered.promise;
  const admission = ensureProjectStores(f.service);
  release.resolve();
  await Promise.all([pending, admission]);
  assert.equal(readSnapshot(f.root)?.issues[0].report, f.report);
});

void test('a restarted display uses the confirmed cache until refresh or operation admission', async (t) => {
  const f = fixture(t);
  await ensureProjectStores(f.service, { fresh: true });
  await closeProjectStores(f.service);
  delete f.service.storeStatus;
  const stores = await ensureProjectStores(f.service, { display: true });
  assert.equal(registeredProjectStores(f.root), stores);
  assert.equal(f.service.storeStatus.unavailable, false);
  assert.equal(f.service.storeStatus.phase, 'cached');
  assert.equal(f.service.storeStatus.checkedAt, readSnapshot(f.root).capturedAt);
  await ensureProjectStores(f.service, { fresh: true });
  assert.equal(f.service.storeStatus.available, true);
  assert.equal(f.service.storeStatus.phase, 'ready');
});

void test('confirmed storage clears a startup warning through serialized polling updates', async (t) => {
  const f = fixture(t);
  await ensureProjectStores(f.service, { fresh: true });
  const flows = createIssueFlows(f.service, { executor: { close() {} }, observer: { observe: async () => ({}) } });
  t.after(() => flows.close());
  f.service.storeStatus = {
    available: false,
    unavailable: true,
    warning: 'Refreshing shared storage. The last saved snapshot is read-only until storage is confirmed.',
  };
  const displayed = JSON.parse(JSON.stringify(await flows.storageView()));
  assert.match(displayed.sharedQueueWarning, /read-only until storage is confirmed/);
  f.service.storeStatus = { available: true, unavailable: false };
  Object.assign(displayed, JSON.parse(JSON.stringify(await flows.storageView())));
  assert.deepEqual(displayed.storeStatus, { available: true, unavailable: false });
  assert.equal(displayed.sharedQueueWarning, null, 'Confirmed storage retained its stale read-only warning.');
  f.service.storeStatus = {
    available: false,
    unavailable: true,
    warning: 'Shared storage is unavailable. Cached data is read-only; local drafts are retained.',
  };
  Object.assign(displayed, JSON.parse(JSON.stringify(await flows.storageView())));
  assert.equal(displayed.storeStatus.unavailable, true);
  assert.match(displayed.sharedQueueWarning, /Shared storage is unavailable/);
});

void test('selected issue display does not wait for the evidence manifest or refresh the entire store again', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const flows = createIssueFlows(f.service, { executor: { close() {} }, observer: { observe: async () => ({}) } });
  t.after(() => flows.close());
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const get = stores.records.get.bind(stores.records);
  let reads = 0;
  stores.records.get = async (key) => {
    if (key === 'evidence/20261122-runtime') {
      reads++;
      entered.resolve();
      await release.promise;
    }
    return get(key);
  };
  stores.refresh = async () => {
    assert.fail('A display must not start a second full store refresh.');
  };
  t.after(() => release.resolve());
  const view = await flows.storageView('20261122-runtime');
  await entered.promise;
  assert.equal(view.storeStatus.available, true);
  await flows.storageView('20261122-runtime');
  assert.equal(reads, 1, 'Selected issue polls share the evidence manifest load.');
  let filesReady = false;
  const files = flows.files('20261122-runtime').then(() => {
    filesReady = true;
  });
  await setImmediate();
  assert.equal(filesReady, false, 'File listings wait for the shared evidence manifest.');
  release.resolve();
  await files;
  assert.equal(reads, 1);
});

void test('retained evidence opens fetch only the requested body and verify it on cold and warm caches', async (t) => {
  const f = fixture(t);
  const id = '20261122-runtime';
  const directory = join(f.root, '.issues/evidence/retained');
  mkdirSync(directory, { recursive: true });
  const evidence = [
    { name: 'proof.txt', body: 'Proof from an earlier runner.\n' },
    { name: 'command.log', body: 'fatal: command failed on the earlier runner\n', key: 'log' },
    { name: 'unopened.txt', body: 'Unrelated evidence.\n' },
    { name: 'chunked.log', body: 'First command entry.\nSecond command entry.\n', key: 'log' },
  ].map(({ name, body, key }) => {
    const path = join(directory, name);
    writeFileSync(path, body);
    return { path, body, sha256: digest(body), key };
  });
  const [proof, log, unopened, journal] = evidence;
  const flow = newFlow({ id, title: 'Retained evidence', content: f.report, request_type: 'feature' }, {});
  flow.blocks
    .find(({ kind }) => kind === 'work')
    .attempts.push({
      id: 'earlier-attempt',
      status: 'blocked',
      evidence: evidence.map(({ path, sha256, key }) => ({ path, sha256, key })),
    });
  writeFileSync(join(f.root, '.issues/flows', id, 'flow.json'), JSON.stringify(flow));
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const record = await stores.records.get('evidence/' + id);
  const first = await stores.artifacts.put({ body: 'First command entry.\n' });
  const second = await stores.artifacts.put({ body: 'Second command entry.\n' });
  const chunks = [
    { from: 0, to: first.bytes, artifact: first },
    { from: first.bytes, to: first.bytes + second.bytes, artifact: second },
  ];
  const files = record.value.files.map(({ ref, ...file }) =>
    file.path === journal.path ? { ...file, chunks } : { ...file, ref }
  );
  await stores.coordination.commit(
    'save-chunked-log',
    [{ key: record.key, revision: record.revision }],
    [{ key: record.key, value: { ...record.value, files } }]
  );
  rmSync(directory, { recursive: true });
  const reads = [];
  const failures = new Map();
  async function countBodyReads(stores) {
    const physical = (await stores.issueArtifacts(id)).physical;
    const get = physical.get.bind(physical);
    t.mock.method(physical, 'get', async (ref) => {
      reads.push(ref.sha256);
      if (failures.has(ref.sha256)) return failures.get(ref.sha256)();
      return get(ref);
    });
  }
  await countBodyReads(stores);
  const flows = createIssueFlows(f.service, { executor: { close() {} }, observer: { observe: async () => ({}) } });
  t.after(() => flows.close());
  assert.equal((await flows.view(id)).issue.id, id);
  assert.deepEqual(reads, [], 'Opening an issue with a cold cache reads no evidence bodies.');

  const listing = await flows.files(id);
  assert.ok(listing.files.includes('source.txt'));
  assert.deepEqual(
    listing.evidence.map(({ path, sha256 }) => [path, sha256]).sort(),
    evidence.map(({ path, sha256 }) => [path, sha256]).sort()
  );
  assert.deepEqual(reads, [], 'Listing retained files reads no evidence bodies.');

  const { artifacts } = await flows.view(id, { requestOnly: true });
  assert.deepEqual(artifacts.map(({ originalPath }) => originalPath).sort(), evidence.map(({ path }) => path).sort());
  const proofId = artifacts.find(({ originalPath }) => originalPath === proof.path).id;
  const logId = artifacts.find(({ originalPath }) => originalPath === log.path).id;
  const journalId = artifacts.find(({ originalPath }) => originalPath === journal.path).id;
  assert.deepEqual(reads, [], 'Rendering cold artifact links and the command log link reads no evidence bodies.');

  failures.set(proof.sha256, () => Buffer.alloc(Buffer.byteLength(proof.body), 'x'));
  await assert.rejects(flows.file(id, proof.path), /unavailable|corrupt/);
  assert.deepEqual(reads.splice(0), [proof.sha256], 'A same-length corrupt response cannot pass the digest check.');
  failures.delete(proof.sha256);
  assert.equal((await flows.file(id, proof.path, proofId)).content, proof.body);
  assert.deepEqual(reads.splice(0), [proof.sha256]);

  assert.equal(readFileSync(await flows.commandLog(id, logId), 'utf8'), log.body);
  assert.deepEqual(reads.splice(0), [log.sha256]);
  assert.equal(readFileSync(await flows.commandLog(id, journalId), 'utf8'), journal.body);
  assert.deepEqual(reads.splice(0), [first.sha256, second.sha256], 'Opening a chunked log fetches only its chunks.');

  failures.set(unopened.sha256, () => {
    throw Object.assign(Error('Fixture evidence is missing.'), { code: 'ARTIFACT_MISSING' });
  });
  await assert.rejects(flows.file(id, unopened.path), /unavailable|corrupt|missing/);
  assert.deepEqual([...new Set(reads.splice(0))], [unopened.sha256], 'A missing body never fetches another file.');

  await closeProjectStores(f.service);
  await countBodyReads(await ensureProjectStores(f.service, { fresh: true }));
  assert.equal((await flows.file(id, proof.path)).content, proof.body);
  const cachedLog = await flows.commandLog(id, logId);
  assert.equal(readFileSync(cachedLog, 'utf8'), log.body);
  assert.equal(readFileSync(await flows.commandLog(id, journalId), 'utf8'), journal.body);
  f.service.storeStatus = { unavailable: true };
  assert.equal((await flows.file(id, cachedLog)).content, log.body, 'Earlier cache paths can be opened offline.');
  f.service.storeStatus = { available: true };
  assert.deepEqual(reads, [], 'A restarted runner reuses verified files and logs from the warm cache.');

  writeFileSync(cachedLog, Buffer.alloc(Buffer.byteLength(log.body), 'x'));
  assert.equal(readFileSync(await flows.commandLog(id, logId), 'utf8'), log.body);
  assert.deepEqual(reads.splice(0), [log.sha256], 'A changed cache entry is repaired using only its retained body.');
});

void test('runtime imports merged reports and large history exactly, preserving issue numbers and source checkout', async (t) => {
  const flow = {
    id: '20261122-runtime',
    revision: 7,
    blocks: [
      {
        kind: 'merge',
        attempts: [{ status: 'completed', result: { pr: 111, revision: 'merged' }, output: 'x'.repeat(650000) }],
      },
    ],
  };
  const f = fixture(t, flow);
  const before = f.git('rev-parse', 'HEAD');
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const saved = await stores.readIssue('20261122-runtime');
  assert.equal(saved.report, f.report);
  assert.equal(saved.number, 193);
  assert.equal(saved.storeId, 'files');
  assert.deepEqual(saved.flow, flow);
  assert.equal(f.git('rev-parse', 'HEAD'), before);
  assert.equal(registeredProjectStores(f.root), stores);
  assert.equal((await stores.records.get('project/bootstrap')).value.status, 'confirmed');
});

void test('unused configured remote stores are lazy, while local edits become retained drafts after activation', async (t) => {
  const f = fixture(t);
  const { revision, ...config } = readStoreConfig(f.root);
  writeStoreConfig(
    f.root,
    {
      ...config,
      stores: [
        ...config.stores,
        {
          id: 'unavailable',
          label: 'Unused database',
          kind: 'postgres',
          roles: ['issue'],
          urlEnv: 'FACTORY_MISSING_STORAGE_URL',
        },
        { id: 'unused-s3', label: 'Unused evidence', kind: 's3', bucketEnv: 'MISSING_FACTORY_BUCKET' },
      ],
    },
    { expectedRevision: revision }
  );
  await ensureProjectStores(f.service, { fresh: true });
  writeFileSync(join(f.root, '.issues/20261122-runtime.md'), f.report + '\nLocal draft.\n');
  await ensureProjectStores(f.service, { fresh: true });
  assert.equal(readFileSync(join(f.root, '.issues/20261122-runtime.md'), 'utf8'), f.report);
  const drafts = join(f.root, '.issues/store-runtime/drafts/20261122-runtime');
  assert.match(readFileSync(join(drafts, readdirSync(drafts)[0]), 'utf8'), /Local draft/);
});

async function cleanupFixture(t) {
  const f = fixture(t);
  const { revision, ...config } = readStoreConfig(f.root);
  const s3 = { id: 'assets', label: 'S3 fixture', kind: 's3', bucket: 's3-fixture', region: 'us-east-1' };
  writeStoreConfig(f.root, { ...config, stores: [...config.stores, s3] }, { expectedRevision: revision });
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const registry = stores.assetUploadRegistry();
  return { f, config, s3, stores, registry };
}

async function interruptedSweep(t, holdScan) {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const {
    f: { service },
    stores,
    registry,
    s3,
  } = await cleanupFixture(t);
  writeFileSync(
    join(service.root, '.issues/triage-labels.md'),
    '| Role | State | Next |\n| ready-for-repro | investigate | closed |\n| closed | closed | — |\n'
  );
  service.discussions = { sessions: new Map() };
  service.codex = { requests: new Map() };
  const restarted = Promise.withResolvers();
  const control = (service.serverControl = serverControl(service, restarted.resolve));
  t.after(() => control.close());
  const deletes = [];
  const object = { bucket: s3.bucket, objectKey: 'queued', sha256: digest('queued'), bytes: 6 };
  await registry.registerArtifactUpload(object, { released: true });
  stores.artifactStores.set(s3.id, {
    kind: 's3',
    matchesRegisteredUpload: () => true,
    async removeRegisteredUploads(uploads) {
      deletes.push(...uploads.map(({ objectKey }) => objectKey));
      return new Map([['queued', null]]);
    },
  });
  const entered = Promise.withResolvers();
  let scans = 0;
  stores.records.retainedPayloads = async ({ onRecord }) => {
    if (++scans === holdScan) {
      entered.resolve();
      await Promise.race([
        release.promise,
        delay(4000, undefined, { ref: false }).then(() => assert.fail('Scan never released')),
      ]);
    }
    onRecord({ key: 'unrelated', refs: [] });
  };
  const pending = cleanProjectAssetUploads(service, { idleOnly: true });
  await Promise.race([entered.promise, pending.then(() => assert.fail('Sweep finished without scanning'))]);
  const [action] = control.actions();
  assert.equal(action.canStop, true);
  assert.equal(action.kind, 'asset-cleanup');
  return { service, control, action, pending, release, restarted, registry, deletes };
}

void test('Stop releases fresh cleanup claims, keeps queued objects and suspends automatic retries', async (t) => {
  const { service, control, action, pending, release, registry, deletes } = await interruptedSweep(t, 2);
  await assert.rejects(
    controlServerAction(service, { runId: action.id + '-stale', operation: 'stop' }),
    /no longer available/
  );
  await controlServerAction(service, { runId: action.id, operation: 'stop' });
  assert.equal(control.actions()[0].status, 'stopping');
  assert.equal(control.status().actions, 1);
  release.resolve();
  assert.equal(await pending, 0);
  assert.equal(control.status().actions, 0);
  assert.equal(control.actions()[0].status, 'stopped');
  assert.equal(await cleanProjectAssetUploads(service, { idleOnly: true }), 0);
  const [queued] = await registry.list('artifact-uploads/');
  assert.equal(queued.value.deletingBy, undefined);
  assert.deepEqual(deletes, []);
});

void test('Restart drains a blocked artifact scan before handing off the server', { timeout: 8000 }, async (t) => {
  const { control, pending, release, restarted, deletes } = await interruptedSweep(t, 1);
  control.request(false);
  while (control.actions()[0]?.status !== 'stopping') await delay(20);
  assert.equal(control.status().phase, 'draining');
  release.resolve();
  assert.equal(await pending, 0);
  await restarted.promise;
  assert.equal(control.status().actions, 0);
  assert.deepEqual(deletes, []);
});

void test('Permanent Delete gets its released object after the background scan yields', async (t) => {
  const { service, control, pending, release, registry, deletes } = await interruptedSweep(t, 2);
  const [queued] = await registry.list('artifact-uploads/');
  const removal = cleanReleasedIssueUploads(service, [queued.key]);
  assert.equal(control.actions()[0].status, 'stopping');
  release.resolve();
  assert.equal(await pending, 0);
  assert.equal(await removal, 1);
  assert.deepEqual(deletes, ['queued']);
  assert.deepEqual(await registry.list('artifact-uploads/'), []);
});

void test('routine Flow checkpoints avoid S3 scans of retained history', async (t) => {
  const { f, config, s3, stores, registry } = await cleanupFixture(t);
  const objects = new Map();
  const reads = [];
  const artifacts = await openArtifactStore(s3, {
    root: f.root,
    projectId: config.projectId,
    registerUpload: (upload) => registry.registerArtifactUpload(upload),
    s3Client: {
      async send(command) {
        const { Key, Body } = command.input;
        if (command.constructor.name === 'PutObjectCommand') {
          objects.set(Key, Buffer.from(Body));
          return {};
        }
        assert.equal(command.constructor.name, 'GetObjectCommand');
        const body = objects.get(Key);
        assert.ok(body);
        reads.push(body.length);
        return { Body: { transformToByteArray: async () => body } };
      },
    },
  });
  stores.artifactStores.set(s3.id, artifacts);
  const raw = await openFilesRecords(config.stores[0], { root: f.root, projectId: config.projectId });
  const legacy = recordStore(
    {
      ...raw,
      commit(request) {
        const { inputDigest, result } = request.receipt;
        return raw.commit({ ...request, receipt: { inputDigest, result } });
      },
    },
    artifacts
  );
  stores.records.retainedPayloads = (options) => legacy.retainedPayloads(options);
  for (let index = 0; index < 3; index++) {
    const key = 'private/history/' + index;
    await legacy.commit({
      operationId: 'legacy-' + index,
      expected: [{ key, revision: null }],
      writes: [{ key, value: { text: String(index).repeat(256 * 1024) } }],
    });
  }
  reads.length = 0;
  await cleanProjectAssetUploads(f.service);
  const scanReads = reads.length;
  assert.ok(scanReads > 0, 'Legacy receipts still require verification during a sweep.');
  reads.length = 0;
  f.service.reviewMode = 'live';
  f.service.serverControl = { status: () => ({ phase: 'idle', actions: 2, operations: 0 }) };
  for (const id of ['one', 'two']) {
    const key = 'flows/' + id;
    await stores.records.commit({
      operationId: 'checkpoint-' + id,
      expected: [{ key, revision: null }],
      writes: [{ key, value: { revision: 1 } }],
    });
    await delay(1200);
  }
  t.diagnostic(JSON.stringify({ retainedBodyReads: reads.length, bytes: reads.reduce((a, b) => a + b, 0) }));
  assert.equal(reads.length, 0, 'Saving progress must not trigger an artifact sweep.');
  await cleanProjectAssetUploads(f.service, { idleOnly: true });
  assert.equal(reads.length, 0, 'The periodic sweep should wait through active work.');
  f.service.serverControl = { status: () => ({ phase: 'idle', actions: 0, operations: 0 }) };
  await cleanProjectAssetUploads(f.service, { idleOnly: true });
  assert.equal(reads.length, scanReads, 'The same retained history is checked at the next idle sweep.');
});

void test('runtime preserves a legacy number assigned during bootstrap', async (t) => {
  const f = fixture(t);
  const id = '20261122-runtime';
  rmSync(join(f.root, '.issues/issue-numbers.json'));
  let assigned;
  Object.defineProperty(f.service, 'projectStores', {
    configurable: true,
    set(stores) {
      Object.defineProperty(this, 'projectStores', { configurable: true, writable: true, value: stores });
      const commit = stores.records.commit.bind(stores.records);
      stores.records.commit = (request) => {
        if (request.writes.some(({ key, value }) => key === 'project/bootstrap' && value.status === 'pending'))
          assigned = ensureIssueNumbers(f.root, [id])[id];
        return commit(request);
      };
    },
  });
  const stores = await ensureProjectStores(f.service, { fresh: true });
  assert.equal(assigned, 1);
  assert.equal((await stores.readIssue(id)).number, assigned);
  assert.equal(readSnapshot(f.root).issues[0].number, assigned);
});

void test('an active legacy attempt blocks bootstrap until explicit recovery', async (t) => {
  const f = fixture(t, { blocks: [{ kind: 'work', attempts: [{ status: 'running' }] }] });
  await assert.rejects(ensureProjectStores(f.service, { fresh: true }), /Recover active legacy attempts/);
  assert.equal(registeredProjectStores(f.root), null);
  assert.equal(readFileSync(join(f.root, '.issues/20261122-runtime.md'), 'utf8'), f.report);
});

void test('a store outage retains the last snapshot for browsing and rejects authoritative mutation admission', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { fresh: true });
  stores.records.get = async () => {
    throw Object.assign(Error('Store unreachable'), { code: 'STORE_UNAVAILABLE' });
  };
  assert.equal(await ensureProjectStores(f.service, { fresh: true, allowCached: true }), stores);
  assert.equal(f.service.storeStatus.unavailable, true);
  assert.equal(readFileSync(join(f.root, '.issues/20261122-runtime.md'), 'utf8'), f.report);
  await assert.rejects(ensureProjectStores(f.service, { fresh: true }), /Store unreachable/);
});

void test('cached display snapshots cannot be mutated and observe the next confirmed generation', async (t) => {
  const f = fixture(t);
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const snapshot = readSnapshot(f.root);
  assert.throws(() => {
    snapshot.issues[0].report = 'Changed outside authority';
  }, TypeError);
  const current = await stores.readIssue('20261122-runtime');
  await stores.saveIssue({
    issueId: current.id,
    report: current.report + '\nConfirmed change.\n',
    expectedRevision: current.revision,
    operationId: 'snapshot-confirmed-change',
  });
  await stores.refresh();
  assert.match(readSnapshot(f.root).issues[0].report, /Confirmed change/);
  assert.equal(snapshot.issues[0].report, f.report);
});

function sharedRunners(t) {
  const first = fixture(t),
    second = fixture(t);
  for (const runner of [first, second])
    runner.git('remote', 'add', 'origin', 'git@github.com:fixture/shared-runtime.git');
  const { revision: _revision, ...base } = readStoreConfig(first.root);
  const directory = join(first.root, '.issues/shared-storage');
  const config = {
    ...base,
    stores: [
      { ...base.stores[0], directory },
      { id: 'new-coordination', label: 'New coordination', kind: 'files', directory, roles: ['coordination'] },
      { id: 'new-artifacts', label: 'New artifacts', kind: 'files', directory, roles: ['artifact'] },
    ],
  };
  for (const runner of [first, second]) writeFileSync(join(runner.root, '.issues/stores.json'), JSON.stringify(config));
  return { first, second };
}

void test('connected runners follow verified Coordination and Artifact cutovers without workspace updates', async (t) => {
  const { first, second } = sharedRunners(t);
  let primary = await ensureProjectStores(first.service, { fresh: true });
  await ensureProjectStores(second.service, { fresh: true });
  const head = second.git('rev-parse', 'HEAD');
  await primary.moveProjectStore({
    role: 'coordination',
    storeId: 'new-coordination',
    operationId: 'verified-coordination-move',
  });
  primary = await ensureProjectStores(first.service, { fresh: true });
  await primary.moveProjectStore({
    role: 'artifacts',
    storeId: 'new-artifacts',
    operationId: 'verified-artifact-move',
  });
  const follower = await ensureProjectStores(second.service, { fresh: true });
  const config = readStoreConfig(second.root);
  assert.equal(config.coordination, 'new-coordination');
  assert.equal(config.artifacts, 'new-artifacts');
  assert.equal((await follower.readIssue('20261122-runtime')).number, 193);
  const ref = await follower.artifacts.put({ body: 'Shared after cutover' });
  assert.equal(ref.storeId, 'new-artifacts');
  assert.equal(second.git('rev-parse', 'HEAD'), head);
});

void test('a runner missing a migrated named store keeps cached browsing and blocks shared changes', async (t) => {
  const { first, second } = sharedRunners(t);
  const primary = await ensureProjectStores(first.service, { fresh: true });
  await ensureProjectStores(second.service, { fresh: true });
  const { revision: _revision, ...config } = readStoreConfig(second.root);
  config.stores = config.stores.filter(({ id }) => id !== 'new-coordination');
  writeFileSync(join(second.root, '.issues/stores.json'), JSON.stringify(config));
  await primary.moveProjectStore({
    role: 'coordination',
    storeId: 'new-coordination',
    operationId: 'missing-target-move',
  });
  await ensureProjectStores(second.service, { fresh: true, allowCached: true });
  assert.equal(second.service.storeStatus.unavailable, true);
  assert.equal(readStoreConfig(second.root).coordination, 'files');
  await assert.rejects(
    ensureProjectStores(second.service, { fresh: true }),
    /Configure the destination coordination store/
  );
});

void test('bootstrap retains nested proof bytes and hydrated evidence survives source removal and store outages', async (t) => {
  const f = fixture(t);
  const directory = join(f.root, '.issues/evidence/original-proof');
  mkdirSync(directory, { recursive: true });
  const log = Buffer.from('Complete original proof output.\n');
  const logPath = join(directory, 'output.txt');
  writeFileSync(logPath, log);
  const summary = JSON.stringify({
    log: { path: 'output.txt', sha256: createHash('sha256').update(log).digest('hex') },
  });
  const proofPath = join(directory, 'summary.json');
  writeFileSync(proofPath, summary);
  const flow = {
    version: 1,
    issueId: '20261122-runtime',
    revision: 0,
    blocks: [{ kind: 'work', attempts: [{ status: 'completed', result: { verification: { proof: proofPath } } }] }],
  };
  writeFileSync(join(f.root, '.issues/flows/20261122-runtime/flow.json'), JSON.stringify(flow));
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const manifest = await stores.records.get('evidence/20261122-runtime');
  assert.equal(manifest.value.files.length, 2);
  assert.equal(manifest.value.gaps.length, 0);
  const get = stores.records.get.bind(stores.records);
  let manifestReads = 0;
  stores.records.get = (key) => {
    if (key === manifest.key) manifestReads++;
    return get(key);
  };
  try {
    const sharedManifest = await projectEvidenceManifest(f.service, flow.issueId);
    for (const [path, content] of [
      [proofPath, summary],
      [logPath, log.toString()],
    ]) {
      const local = await openProjectEvidence(f.service, flow.issueId, path, undefined, { manifest: sharedManifest });
      assert.equal(readFileSync(local, 'utf8'), content);
    }
    assert.equal(manifestReads, 1, 'Opening both retained files shares the original manifest read.');
  } finally {
    stores.records.get = get;
  }
  const [hydrated] = await hydrateProjectEvidence(f.service, '20261122-runtime');
  assert.equal(hydrated.gaps.length, 0);
  rmSync(directory, { recursive: true });
  assert.equal(readFileSync(evidencePath(f.root, proofPath), 'utf8'), summary);
  assert.deepEqual(readFileSync(evidencePath(f.root, logPath)), log);
  await closeProjectStores(f.service);
  await ensureProjectStores(f.service, { fresh: true });
  f.service.storeStatus = { unavailable: true };
  const [cached] = await hydrateProjectEvidence(f.service, null, { path: proofPath });
  assert.equal(cached.gaps.length, 0);
  assert.equal(readFileSync(evidencePath(f.root, proofPath), 'utf8'), summary);
});

async function retainedEvidenceFixture(t) {
  const f = fixture(t);
  const directory = join(f.root, '.issues/evidence/cache-reuse');
  mkdirSync(directory, { recursive: true });
  const available = join(directory, 'available.txt');
  const historical = join(directory, 'removed-historical-proof.txt');
  writeFileSync(available, 'Verified retained evidence.\n');
  const flow = {
    version: 1,
    issueId: '20261122-runtime',
    revision: 0,
    blocks: [
      { kind: 'work', attempts: [{ status: 'completed', evidence: [{ path: available }, { path: historical }] }] },
    ],
  };
  writeFileSync(join(f.root, '.issues/flows/20261122-runtime/flow.json'), JSON.stringify(flow));
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const record = await stores.records.get('evidence/20261122-runtime');
  assert.equal(record.value.files.length, 1);
  assert.equal(record.value.gaps.length, 1);
  return { ...f, stores, record, available };
}

void test('unchanged evidence with permanent historical gaps reuses verified materialization without rewriting files', async (t) => {
  const f = await retainedEvidenceFixture(t);
  const { stores, record, available } = f;
  const [first] = await hydrateProjectEvidence(f.service, '20261122-runtime');
  assert.equal(first.files.length, 1);
  assert.equal(first.gaps.length, 1);
  const path = first.resolve(available);
  utimesSync(path, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
  const before = statSync(path, { bigint: true });
  const [second] = await hydrateProjectEvidence(f.service, '20261122-runtime');
  const after = statSync(path, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(second, first, 'Permanent manifest gaps cannot be recovered by rehydrating the same revision.');
  assert.equal(second.read(available).toString(), 'Verified retained evidence.\n');
  const addedPath = join(f.root, '.issues/evidence/newly-retained.txt');
  const ref = await stores.artifacts.put({ body: 'New manifest evidence.\n' });
  await stores.coordination.commit(
    'append-manifest-file',
    [{ key: record.key, revision: record.revision }],
    [
      {
        key: record.key,
        value: {
          ...record.value,
          files: [...record.value.files, { path: addedPath, sha256: ref.sha256, bytes: ref.bytes, ref }],
        },
      },
    ]
  );
  const [changed] = await hydrateProjectEvidence(f.service, '20261122-runtime');
  assert.notEqual(changed, first);
  assert.equal(changed.files.length, 2);
  assert.equal(changed.gaps.length, 1);
  assert.equal(changed.read(addedPath).toString(), 'New manifest evidence.\n');
});

void test('unchanged manifests retry newly unavailable or corrupt artifacts while preserving historical gaps', async (t) => {
  for (const failure of ['unavailable', 'corrupt'])
    await t.test(failure, async (t) => {
      const f = await retainedEvidenceFixture(t);
      const physical = (await f.stores.issueArtifacts('20261122-runtime')).physical;
      const get = physical.get;
      physical.get = async () => {
        if (failure === 'unavailable') throw Error('Temporary artifact outage.');
        return Buffer.from('Corrupt transport bytes.');
      };
      const [incomplete] = await hydrateProjectEvidence(f.service, '20261122-runtime');
      assert.equal(incomplete.files.length, 0);
      assert.equal(incomplete.gaps.length, 2);
      physical.get = get;
      const [recovered] = await hydrateProjectEvidence(f.service, '20261122-runtime');
      assert.notEqual(recovered, incomplete);
      assert.equal(recovered.files.length, 1);
      assert.equal(recovered.gaps.length, 1);
      assert.equal(recovered.read(f.available).toString(), 'Verified retained evidence.\n');
      const [cached] = await hydrateProjectEvidence(f.service, '20261122-runtime');
      assert.equal(cached, recovered);
    });
});

void test('lazy Git providers expose atomic metadata transactions without opening unused stores', async (t) => {
  const f = fixture(t);
  f.git('remote', 'add', 'origin', f.root);
  const { revision, ...config } = readStoreConfig(f.root);
  writeStoreConfig(
    f.root,
    {
      ...config,
      stores: [
        ...config.stores,
        { id: 'git-metadata', label: 'Git metadata', kind: 'git', roles: ['coordination'], branch: 'queue' },
      ],
    },
    { expectedRevision: revision }
  );
  const stores = await ensureProjectStores(f.service, { fresh: true });
  const records = stores.recordStores.get('git-metadata');
  assert.equal(typeof records.transaction, 'function');
  await records.transaction(async () => {
    await records.commit({
      operationId: 'one',
      expected: [{ key: 'one', revision: null }],
      writes: [{ key: 'one', value: 1 }],
    });
    await records.commit({
      operationId: 'two',
      expected: [{ key: 'two', revision: null }],
      writes: [{ key: 'two', value: 2 }],
    });
  });
  assert.equal(f.git('rev-list', '--count', 'queue'), '1');
  assert.equal((await records.get('two')).value, 2);
});

void test('legacy Git import publishes reports, large artifacts and catalog entries together', async (t) => {
  const f = fixture(t);
  f.git('remote', 'add', 'origin', f.root);
  const config = readStoreConfig(f.root);
  delete config.revision;
  config.mode = 'remote';
  config.stores[0] = { ...config.stores[0], kind: 'git', branch: 'queue' };
  writeFileSync(join(f.root, '.issues/stores.json'), JSON.stringify(config));
  const report = f.report + 'large report '.repeat(3000);
  writeFileSync(join(f.root, '.issues/20261122-runtime.md'), report);
  const stores = await ensureProjectStores(f.service, { fresh: true });
  assert.equal((await stores.readIssue('20261122-runtime')).report, report);
  const commits = f.git('rev-list', '--reverse', 'queue').trim().split('\n');
  const first = commits.find((commit) => f.git('ls-tree', '-r', '--name-only', commit).trim().split('\n').length > 2);
  assert.ok(first);
  const records = f
    .git('ls-tree', '-r', '--name-only', first)
    .trim()
    .split('\n')
    .filter((path) => path.includes('/records/'))
    .map((path) => JSON.parse(f.git('show', first + ':' + path)).key);
  assert.ok(records.some((key) => key.startsWith('artifact/')));
  assert.ok(records.includes('catalog/20261122-runtime'));
  assert.ok(records.some((key) => key.startsWith('issues/20261122-runtime/')));
});
