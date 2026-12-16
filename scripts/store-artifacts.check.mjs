import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  readDiagnosticActivity,
  readProjectS3Activity,
  withDiagnosticContext,
} from './factory-ui/diagnostic-activity.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { readStoreConfig, writeStoreConfig } from './factory-ui/stores/config.mjs';
import { closeProjectStores, testStoreConnection } from './factory-ui/stores/runtime.mjs';

const live = process.env.FACTORY_STORES_LIVE === '1';
const sourceRoot = process.env.FACTORY_STORES_ENV_ROOT || process.cwd();
const diagnosticHome = await mkdtemp(join(tmpdir(), 'timey-artifact-diagnostics-'));
process.env.XDG_STATE_HOME = diagnosticHome;
test.after(() => rm(diagnosticHome, { recursive: true, force: true }));

test('S3 diagnostics count commands and completed object bytes without retaining object locations', async () => {
  const body = Buffer.from('retained bytes');
  const objectAddress = 'private-test-object-name';
  const readFailure = Error('private-test-provider-response');
  const responses = [
    { $metadata: { attempts: 2 } },
    { Body: { transformToByteArray: async () => body } },
    { Contents: [{ Key: objectAddress }] },
    { ContentLength: 900_000 },
    {
      $metadata: { attempts: 3 },
      Body: {
        async transformToByteArray() {
          throw readFailure;
        },
      },
    },
    Error('private-test-credential-chain-error'),
  ];
  const root = process.cwd();
  const store = await openArtifactStore(
    { id: 's3-requests', kind: 's3', bucket: 'private-test-bucket', region: 'us-east-1' },
    {
      root,
      projectId: 's3-diagnostic-project',
      s3Client: {
        async send() {
          const response = responses.shift();
          if (response instanceof Error) throw response;
          return response;
        },
      },
    }
  );
  await withDiagnosticContext(root, { issueId: 'diagnostic-issue' }, async () => {
    const ref = await store.put({ body });
    assert.deepEqual(await store.get(ref), body);
    await store.probe();
    await assert.rejects(store.get(ref), { code: 'STORE_UNAVAILABLE' });
    await assert.rejects(store.put({ body }), { code: 'STORE_UNAVAILABLE' });
  });
  assert.equal(responses.length, 0);
  const rows = readDiagnosticActivity().rows.filter(
    ({ category, store }) => category === 's3' && store === 's3-requests'
  );
  assert.equal(JSON.stringify(rows).includes('private-test-'), false);
  assert.ok(
    rows.every(({ project, issueId }) => project === 's3-diagnostic-project' && issueId === 'diagnostic-issue')
  );
  assert.deepEqual(
    rows
      .toReversed()
      .map(({ operation, attempts, bytesRead, bytesWritten, status }) => [
        operation,
        attempts,
        bytesRead,
        bytesWritten,
        status,
      ]),
    [
      ['PutObject', 2, 0, body.length, 'Completed'],
      ['GetObject', 1, body.length, 0, 'Completed'],
      ['ListObjectsV2', 1, 0, 0, 'Completed'],
      ['HeadObject', 1, 0, 0, 'Completed'],
      ['GetObject', 3, 0, 0, 'Failed'],
      ['PutObject', 0, 0, 0, 'Failed'],
    ]
  );
});

test('S3 diagnostics persist conditional upload conflicts and their readback bytes', async (t) => {
  const projectId = 's3-conflict-project';
  const body = Buffer.from('retained bytes');
  const corrupt = Buffer.alloc(body.length);
  const rejected = (httpStatusCode) =>
    Object.assign(Error('private-provider-message'), { $metadata: { httpStatusCode, attempts: 1 } });
  const download = (bytes) => ({
    Body: {
      async transformToByteArray() {
        if (bytes instanceof Error) throw bytes;
        return bytes;
      },
    },
  });
  const responses = [
    {},
    download(body),
    rejected(409),
    download(body),
    rejected(412),
    download(body),
    rejected(409),
    download(corrupt),
    rejected(412),
    download(Error('private-body-error')),
    rejected(403),
    download(body),
  ];
  const keys = new Set();
  const store = await openArtifactStore(
    { id: 's3', kind: 's3', bucket: 'private-bucket', region: 'us-east-1', prefix: 'private-object-prefix' },
    {
      root: process.cwd(),
      projectId,
      s3Client: {
        async send({ input }) {
          keys.add(input.Key);
          const response = responses.shift();
          assert.ok(response, 'Unexpected S3 request');
          if (response instanceof Error) throw response;
          return response;
        },
      },
    }
  );
  const ref = await store.put({ body, verify: true });
  assert.deepEqual(await store.put({ body, verify: true }), ref);
  assert.deepEqual(await store.put({ body }), ref);
  await assert.rejects(store.put({ body }), { code: 'ARTIFACT_CORRUPT' });
  await assert.rejects(store.put({ body }), { code: 'STORE_UNAVAILABLE' });
  await assert.rejects(store.put({ body }), { code: 'STORE_UNAVAILABLE' });
  assert.deepEqual(await store.get(ref), body);
  assert.equal(responses.length, 0);
  assert.equal(keys.size, 1);

  const { totals: rows, recent } = readProjectS3Activity(projectId);
  const totals = rows.map((row) => ({ ...row }));
  assert.deepEqual(totals, [
    {
      project: projectId,
      store: 's3',
      operation: 'GetObject',
      calls: 6,
      attempts: 5,
      failures: 1,
      bytesRead: 70,
      bytesWritten: 0,
      putConflicts: 0,
      otherPutFailures: 0,
      conflictReadbackCalls: 4,
      conflictReadbackBytes: 42,
    },
    {
      project: projectId,
      store: 's3',
      operation: 'PutObject',
      calls: 6,
      attempts: 6,
      failures: 5,
      bytesRead: 0,
      bytesWritten: 14,
      putConflicts: 4,
      otherPutFailures: 1,
      conflictReadbackCalls: 0,
      conflictReadbackBytes: 0,
    },
  ]);
  assert.deepEqual(
    recent.filter(({ s3Kind }) => s3Kind === 'conflict-readback').map(({ status, bytesRead }) => [status, bytesRead]),
    [
      ['Failed', 0],
      ['Completed', 14],
      ['Completed', 14],
      ['Completed', 14],
    ]
  );
  assert.equal(JSON.stringify({ totals, recent, rows: readDiagnosticActivity().rows }).includes('private-'), false);

  const diagnostics = new URL('./factory-ui/diagnostic-activity.mjs', import.meta.url).href;
  const restarted = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { readProjectS3Activity } from ${JSON.stringify(diagnostics)};
       console.log(JSON.stringify(readProjectS3Activity(${JSON.stringify(projectId)}).totals));`,
    ],
    { encoding: 'utf8' }
  );
  assert.deepEqual(JSON.parse(restarted), totals);
  t.diagnostic('Persisted totals after restart: ' + restarted.trim());
});

test('S3 revalidates unchanged coordination reads and reports changed or missing objects', async () => {
  const body = Buffer.from('retained bytes');
  const etag = '"original"';
  const objects = new Map();
  const requests = [];
  let downloaded = 0;
  const store = await s3ProbeFixture(async ({ constructor, input }) => {
    if (constructor.name === 'PutObjectCommand') {
      objects.set(input.Key, { bytes: input.Body, etag });
      return {};
    }
    assert.equal(constructor.name, 'GetObjectCommand');
    requests.push(input);
    const object = objects.get(input.Key);
    if (!object) throw Object.assign(Error('Missing'), { $metadata: { httpStatusCode: 404 } });
    if (input.IfNoneMatch === object.etag)
      throw Object.assign(Error('Not Modified'), { $metadata: { httpStatusCode: 304, attempts: 1 } });
    return {
      ETag: object.etag,
      Body: {
        async transformToByteArray() {
          downloaded += object.bytes.length;
          return object.bytes;
        },
      },
    };
  });
  const coordinationRef = await store.put({ body, purpose: 'coordination' });
  const evidenceRef = await store.put({ body });

  const first = await store.get(coordinationRef);
  assert.deepEqual(first, body);
  first.fill(0);
  const second = await store.get(coordinationRef);
  assert.deepEqual(second, body);
  second.fill(0);
  assert.deepEqual(await store.get(coordinationRef), body);
  assert.equal(downloaded, body.length);
  assert.deepEqual(
    requests.map(({ IfNoneMatch }) => IfNoneMatch),
    [undefined, etag, etag]
  );
  const { Key: coordinationKey } = requests[0];

  assert.deepEqual(await store.get(evidenceRef), body);
  assert.deepEqual(await store.get(evidenceRef), body);
  assert.equal(downloaded, body.length * 3);
  assert.ok(requests.slice(3).every(({ Key, IfNoneMatch }) => Key !== coordinationKey && IfNoneMatch === undefined));

  objects.set(coordinationKey, { bytes: Buffer.alloc(body.length), etag: '"changed"' });
  await assert.rejects(store.get(coordinationRef), { code: 'ARTIFACT_CORRUPT' });
  objects.delete(coordinationKey);
  await assert.rejects(store.get(coordinationRef), { code: 'ARTIFACT_MISSING' });
});

test('S3 cleanup removes versions and delete markers only for the registered key', async () => {
  const versions = [];
  const deletions = [];
  const store = await openArtifactStore(
    { id: 's3', kind: 's3', bucket: 'disposable-fixture', region: 'us-east-1' },
    {
      root: process.cwd(),
      projectId: 'fixture',
      s3Client: {
        async send(command) {
          if (command.constructor.name === 'HeadObjectCommand')
            throw Object.assign(Error('The current version is deleted.'), { name: 'NotFound' });
          if (command.constructor.name === 'GetBucketVersioningCommand') return { Status: 'Enabled' };
          if (command.constructor.name === 'ListObjectVersionsCommand')
            return {
              Versions: versions.filter(({ marker }) => !marker),
              DeleteMarkers: versions.filter(({ marker }) => marker),
            };
          if (command.constructor.name === 'DeleteObjectsCommand') {
            for (const entry of command.input.Delete.Objects) {
              deletions.push(entry);
              versions.splice(
                versions.findIndex(({ Key, VersionId }) => Key === entry.Key && VersionId === entry.VersionId),
                1
              );
            }
            return {};
          }
          assert.fail('Unexpected S3 command ' + command.constructor.name);
        },
      },
    }
  );
  const upload = store.describeUpload({ sha256: 'a'.repeat(64), bytes: 15 });
  const key = upload.objectKey;
  const neighbor = { Key: key + '-neighbor', VersionId: '3' };
  versions.push({ Key: key, VersionId: '1' }, { Key: key, VersionId: '2', marker: true }, neighbor);
  assert.equal(await store.removeRegisteredUpload({ ...upload, objectKey: 'another-project' }), false);
  assert.equal(await store.removeRegisteredUpload(upload), true);
  assert.deepEqual(deletions, [
    { Key: key, VersionId: '1' },
    { Key: key, VersionId: '2' },
  ]);
  assert.deepEqual(versions, [neighbor]);
});

test('S3 bulk cleanup uses bounded conditional requests and reports each failed key', async () => {
  const deleted = [];
  const batches = [];
  const store = await s3ProbeFixture(async ({ constructor, input }) => {
    if (constructor.name === 'GetBucketVersioningCommand') return {};
    if (constructor.name === 'HeadObjectCommand') return { ContentLength: 3, ETag: '"same-bytes"' };
    assert.equal(constructor.name, 'DeleteObjectsCommand');
    assert.equal(input.Bucket, 'fixture-bucket');
    const { Objects } = input.Delete;
    batches.push(Objects);
    const Errors = [];
    for (const { Key, ETag } of Objects) {
      assert.equal(ETag, '"same-bytes"');
      if (Key === denied.objectKey) Errors.push({ Key, Code: 'AccessDenied' });
      else deleted.push(Key);
    }
    return { Errors };
  });
  const uploads = Array.from({ length: 1002 }, (_, index) =>
    store.describeUpload({ sha256: index.toString(16).padStart(64, '0'), bytes: 3 })
  );
  const [, denied] = uploads;
  const outcomes = await store.removeRegisteredUploads(uploads);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [1000, 2]
  );
  assert.equal(new Set(deleted).size, 1001);
  assert.equal(outcomes.get(denied.objectKey).providerCode, 'AccessDenied');
  assert.deepEqual(
    [...outcomes.entries()].filter(([, error]) => error).map(([key]) => key),
    [denied.objectKey]
  );
});

test('S3 bulk cleanup retries the remaining versions of a failed key', async () => {
  const versions = new Map();
  const batches = [];
  let denyVersion = true;
  const store = await s3ProbeFixture(async ({ constructor, input }) => {
    switch (constructor.name) {
      case 'GetBucketVersioningCommand':
        return { Status: 'Enabled' };
      case 'HeadObjectCommand':
        throw Object.assign(Error('Current version is gone'), { name: 'NotFound' });
      case 'ListObjectVersionsCommand': {
        const entries = [...versions.values()].filter(({ Key }) => Key.startsWith(input.Prefix));
        return {
          Versions: entries.filter(({ marker }) => !marker),
          DeleteMarkers: entries.filter(({ marker }) => marker),
        };
      }
      case 'DeleteObjectsCommand': {
        const { Objects } = input.Delete;
        batches.push(Objects);
        const Errors = [];
        for (const { Key, VersionId } of Objects) {
          if (VersionId === 'held' && denyVersion) Errors.push({ Key, VersionId, Code: 'AccessDenied' });
          else versions.delete(VersionId);
        }
        return { Errors };
      }
      default:
        assert.fail('Unexpected S3 command ' + constructor.name);
    }
  });
  const first = store.describeUpload({ sha256: 'a'.repeat(64), bytes: 3 });
  const second = store.describeUpload({ sha256: 'b'.repeat(64), bytes: 3, purpose: 'coordination' });
  for (const version of [
    { Key: first.objectKey, VersionId: 'held' },
    { Key: first.objectKey, VersionId: 'ok' },
    { Key: second.objectKey, VersionId: 'marker', marker: true },
    { Key: first.objectKey + '-not-an-artifact', VersionId: 'neighbor' },
  ])
    versions.set(version.VersionId, version);

  const outcomes = await store.removeRegisteredUploads([first, second]);
  assert.deepEqual(batches, [
    [
      { Key: first.objectKey, VersionId: 'held' },
      { Key: first.objectKey, VersionId: 'ok' },
      { Key: second.objectKey, VersionId: 'marker' },
    ],
  ]);
  assert.equal(outcomes.get(first.objectKey).providerCode, 'AccessDenied');
  assert.equal(outcomes.get(second.objectKey), null);
  assert.deepEqual([...versions.keys()], ['held', 'neighbor']);

  denyVersion = false;
  assert.equal((await store.removeRegisteredUploads([first])).get(first.objectKey), null);
  assert.deepEqual(batches.at(-1), [{ Key: first.objectKey, VersionId: 'held' }]);
  assert.deepEqual([...versions.keys()], ['neighbor']);
});

test('S3 upload ownership spans conditional conflict readback', async () => {
  let ownsUpload = false;
  const commands = [];
  const body = Buffer.from('concurrent immutable upload');
  const store = await openArtifactStore(
    { id: 's3', kind: 's3', bucket: 'disposable-fixture', region: 'us-east-1' },
    {
      root: process.cwd(),
      projectId: 'fixture',
      async withUpload(upload, write) {
        assert.equal(upload.bytes, body.length);
        ownsUpload = true;
        try {
          return await write();
        } finally {
          ownsUpload = false;
        }
      },
      s3Client: {
        async send({ constructor }) {
          assert.ok(ownsUpload);
          commands.push(constructor.name);
          if (constructor.name === 'PutObjectCommand')
            throw Object.assign(Error('Object exists'), { $metadata: { httpStatusCode: 412 } });
          assert.equal(constructor.name, 'GetObjectCommand');
          return { Body: { transformToByteArray: async () => body } };
        },
      },
    }
  );
  assert.equal((await store.put({ body })).bytes, body.length);
  assert.equal(ownsUpload, false);
  assert.deepEqual(commands, ['PutObjectCommand', 'GetObjectCommand']);
});

async function fixture(t, kind) {
  const root = await mkdtemp(join(tmpdir(), 'factory-artifacts-'));

  const projectId = 'test-' + randomUUID();
  const config = { id: 'contract-' + kind, kind, directory: join(root, 'objects'), prefix: 'factory/tests/artifacts' };
  if (kind === 'git') {
    const remote = join(root, 'remote.git');
    execFileSync('git', ['init', '--bare', '-q', remote]);
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'config', 'user.email', 'fixture@example.invalid']);
    execFileSync('git', ['-C', root, 'config', 'user.name', 'Artifact fixture']);
    await writeFile(join(root, 'source.txt'), 'Unchanged source\n');
    execFileSync('git', ['-C', root, 'add', 'source.txt']);
    execFileSync('git', ['-C', root, 'commit', '-qm', 'Source']);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
    Object.assign(config, { remote: 'origin', branch: 'artifact-contract' });
  }
  const options = { root: ['s3', 'postgres'].includes(kind) ? sourceRoot : root, projectId };
  const store = await openArtifactStore(config, options);
  const refs = [];
  t.after(async () => {
    try {
      for (const ref of refs) await store.remove(ref);
      assert.equal((await store.list()).length, 0, 'The test project artifact namespace must be empty after cleanup.');
    } finally {
      try {
        await store.close?.();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  return { store, root, refs, config, options };
}

for (const kind of ['files', 'git', 'postgres', 's3']) {
  const skip = !live && ['postgres', 's3'].includes(kind);
  test(
    `Artifact contract ${kind}: exact bytes, large output, deduplication, inventory and deletion`,
    { skip },
    async (t) => {
      const { store, root, refs } = await fixture(t, kind);
      const source = kind === 'git' && execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
      const contents = Buffer.alloc(1024 * 1024 + 17, 193);
      const first = await store.put({ body: contents, mediaType: 'application/octet-stream' });
      refs.push(first);
      assert.deepEqual(await store.get(first), contents);
      assert.deepEqual(await store.put({ body: contents }), first);
      assert.equal((await store.inspect(first)).bytes, contents.length);
      assert.equal((await store.list()).filter((ref) => ref.sha256 === first.sha256).length, 1);
      const streamed = [];
      for await (const chunk of await store.open(first)) streamed.push(Buffer.from(chunk));
      assert.deepEqual(Buffer.concat(streamed), contents);
      await assert.rejects(store.get({ ...first, sha256: '0'.repeat(64) }), /another project|artifact/i);
      await assert.rejects(store.get({ ...first, bytes: first.bytes + 1 }), /changed/i);
      await assert.rejects(store.get({ ...first, storeId: 'another-store' }), /store/i);
      await store.remove(first);
      assert.equal(await store.inspect(first), null);
      const again = await store.put({ body: contents });
      assert.deepEqual(await store.get(again), contents);
      if (source) assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }), source);
    }
  );

  test(`Artifact contract ${kind}: connection probes preserve empty and populated stores`, { skip }, async (t) => {
    const { store, refs } = await fixture(t, kind);
    assert.deepEqual(await store.probe(), { ok: true });
    assert.deepEqual(await store.list(), []);
    const body = Buffer.from('Evidence remains unchanged after a connection probe.');
    const populated = await store.put({ body });
    const empty = await store.put({ body: Buffer.alloc(0) });
    refs.push(populated, empty);
    const before = (await store.list()).map((ref) => ref.sha256).sort();
    assert.deepEqual(await store.probe(), { ok: true });
    assert.deepEqual((await store.list()).map((ref) => ref.sha256).sort(), before);
    assert.deepEqual(await store.get(populated), body);
    assert.deepEqual(await store.get(empty), Buffer.alloc(0));
  });

  test(`Artifact contract ${kind}: concurrent identical writes retain one verified object`, { skip }, async (t) => {
    const { store, refs } = await fixture(t, kind);
    const body = Buffer.from('Concurrent immutable evidence\n');
    const results = await Promise.all(Array.from({ length: 4 }, () => store.put({ body })));
    refs.push(results[0]);
    assert.equal(new Set(results.map((ref) => ref.key)).size, 1);
    assert.deepEqual(await store.get(results[0]), body);
  });
}

test('file artifact reads detect modified evidence and reject symbolic links', async (t) => {
  const { store, config, options, root, refs } = await fixture(t, 'files');
  const ref = await store.put({ body: Buffer.from('Original evidence') });
  refs.push(ref);
  const file = join(config.directory, options.projectId, ref.sha256);
  await writeFile(file, 'Changed evidence');
  await assert.rejects(store.get(ref), /changed/);
  await rm(file);
  const outside = join(root, 'unrelated-secret');
  await writeFile(outside, 'Original evidence');
  await symlink(outside, file);
  await assert.rejects(store.get(ref), /regular file/);
});

async function s3ProbeFixture(send) {
  return openArtifactStore(
    { id: 'bounded-s3', kind: 's3', bucket: 'fixture-bucket', region: 'eu-central-1', prefix: 'fixture-artifacts' },
    { root: tmpdir(), projectId: 'bounded-project', s3Client: { send } }
  );
}

const probePrefix = 'fixture-artifacts/bounded-project/sha256/';
const probeKey = probePrefix + 'a'.repeat(64);

test('S3 connection probes inspect at most one object without downloading, writing or paging history', async () => {
  const calls = [];
  const store = await s3ProbeFixture(async (command) => {
    calls.push({ name: command.constructor.name, input: command.input });
    if (command.constructor.name === 'ListObjectsV2Command')
      return {
        Contents: [{ Key: probeKey, Size: 5 * 1024 ** 3 }],
        IsTruncated: true,
        NextContinuationToken: 'more-than-five-thousand-objects',
      };
    assert.equal(
      command.constructor.name,
      'HeadObjectCommand',
      'A connection probe must not read or mutate artifact bodies.'
    );
    return { ContentLength: 5 * 1024 ** 3 };
  });
  assert.deepEqual(await store.probe(), { ok: true });
  assert.deepEqual(calls, [
    { name: 'ListObjectsV2Command', input: { Bucket: 'fixture-bucket', Prefix: probePrefix, MaxKeys: 1 } },
    { name: 'HeadObjectCommand', input: { Bucket: 'fixture-bucket', Key: probeKey } },
  ]);
});

test('S3 connection probes on empty stores make one bounded listing request', async () => {
  const calls = [];
  const store = await s3ProbeFixture(async (command) => {
    calls.push(command);
    assert.equal(command.constructor.name, 'ListObjectsV2Command');
    return { Contents: [] };
  });
  assert.deepEqual(await store.probe(), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.MaxKeys, 1);
});

for (const failedRequest of ['ListObjectsV2Command', 'HeadObjectCommand']) {
  test(`S3 connection probe sanitizes ${failedRequest} failures`, async () => {
    const store = await s3ProbeFixture(async (command) => {
      if (command.constructor.name === failedRequest)
        throw Object.assign(Error('private-provider-credential-value'), { name: 'AccessDenied' });
      return { Contents: [{ Key: probeKey }] };
    });
    await assert.rejects(store.probe(), (error) => {
      assert.equal(error.code, 'STORE_UNAVAILABLE');
      assert.equal(error.providerCode, 'AccessDenied');
      assert.equal(error.message.includes('private-provider-credential-value'), false);
      return true;
    });
  });
}

test('Artifact-only runtime connection tests probe without inspecting unrelated stored history', async (t) => {
  const { root, config } = await fixture(t, 'files');
  const { revision, ...registry } = readStoreConfig(root);
  writeStoreConfig(
    root,
    {
      ...registry,
      stores: [
        ...registry.stores,
        { id: 'probe-only', label: 'Artifact probe', kind: 'files', directory: config.directory, roles: ['artifact'] },
      ],
    },
    { expectedRevision: revision }
  );
  await mkdir(join(config.directory, registry.projectId, 'f'.repeat(64)), { recursive: true });
  const service = { root };
  t.after(() => closeProjectStores(service));
  assert.deepEqual(await testStoreConnection(service, 'probe-only'), {
    ok: true,
    message: 'Store connection verified.',
  });
  assert.deepEqual(await testStoreConnection(service, 'files'), { ok: true, message: 'Store connection verified.' });
});

test('Git artifact writes recover after a failed upload and serialize simultaneous branch updates', async (t) => {
  const { store, refs } = await fixture(t, 'git');
  const original = store.records.commit.bind(store.records);
  let busy = false;
  let first = true;
  store.records.commit = async (request) => {
    assert.equal(busy, false);
    busy = true;
    try {
      if (first) {
        first = false;
        throw Error('Failed upload');
      }
      return await original(request);
    } finally {
      busy = false;
    }
  };
  const results = await Promise.allSettled(['first', 'second', 'third'].map((body) => store.put({ body })));
  refs.push(...results.filter((entry) => entry.status === 'fulfilled').map((entry) => entry.value));
  assert.deepEqual(
    results.map((entry) => entry.status),
    ['rejected', 'fulfilled', 'fulfilled']
  );
  assert.deepEqual(await Promise.all(refs.map(async (ref) => (await store.get(ref)).toString())), ['second', 'third']);
});
