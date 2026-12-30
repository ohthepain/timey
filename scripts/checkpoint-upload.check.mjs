import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';

const body = Buffer.from('test bundle');

async function fixture(t, write) {
  const controller = new AbortController();
  const messages = [];
  const requests = [];
  let stored;
  let writes = 0;
  const s3Client = {
    async send({ constructor, input }, options) {
      assert.equal(options.abortSignal, controller.signal);
      requests.push(constructor.name);
      if (constructor.name === 'HeadObjectCommand') {
        if (!stored) throw Object.assign(Error(), { name: 'NotFound' });
        return { ContentLength: stored.length };
      }
      if (constructor.name === 'GetObjectCommand') return { Body: { transformToByteArray: async () => stored } };
      assert.equal(input.IfNoneMatch, '*');
      return write(++writes, (bytes = body) => {
        stored = bytes;
      });
    },
  };
  const store = await openArtifactStore(
    { id: 'test', kind: 's3', bucket: 'private-bucket', region: 'us-east-1' },
    { root: process.cwd(), projectId: 'test', s3Client }
  );
  const checkpoint = {
    purpose: 'incremental',
    signal: controller.signal,
    onUploadFailure(message) {
      messages.push(message);
      t.diagnostic(message);
      assert.match(message, /incremental source checkpoint, 11 bytes, \w+, \d{4}-\d\d-\d\dT.*Z, attempt [123]\/3/);
      assert.doesNotMatch(message, /private/);
    },
  };
  return {
    messages,
    requests,
    controller,
    upload: (options) => store.put({ body, checkpoint: { ...checkpoint, ...options } }),
  };
}

function fail(code) {
  throw Object.assign(Error('private-credential'), { code });
}

test('checkpoint verifies a lost final reply and reuses the object on Resume', async (t) => {
  const f = await fixture(t, (n, save) => {
    if (n === 1) fail('EPIPE');
    if (n === 2) fail('ETIMEDOUT');
    save();
    fail('RequestTimeout');
  });
  const ref = await f.upload();
  assert.match(f.messages[0], /Retry in 250 ms/);
  assert.match(f.messages[1], /Retry in 500 ms/);
  assert.deepEqual(await f.upload(), ref);
  assert.deepEqual(f.requests, [
    ...Array(3).fill(['HeadObjectCommand', 'PutObjectCommand']).flat(),
    'HeadObjectCommand',
    'GetObjectCommand',
    'HeadObjectCommand',
    'GetObjectCommand',
  ]);
});

for (const bytes of [Buffer.from('short'), Buffer.from('fake bundle')]) {
  test('checkpoint refuses to overwrite incorrect ' + (bytes.length === body.length ? 'digest' : 'size'), async (t) => {
    const f = await fixture(t, (_, save) => {
      save(bytes);
      fail('RequestTimeout');
    });
    await assert.rejects(f.upload(), { code: 'ARTIFACT_CORRUPT' });
    assert.equal(f.requests.filter((x) => x === 'PutObjectCommand').length, 1);
  });
}

test('checkpoint stops on denied access', async (t) => {
  const f = await fixture(t, () => fail('AccessDenied'));
  await assert.rejects(f.upload(), { code: 'ARTIFACT_UPLOAD_FAILED', message: /AccessDenied.*permissions/ });
  assert.equal(f.messages.length, 1);
});

test('checkpoint cancellation interrupts backoff', async (t) => {
  const f = await fixture(t, () => {
    setImmediate(() => f.controller.abort());
    fail('EPIPE');
  });
  await assert.rejects(f.upload(), { name: 'AbortError' });
  assert.equal(f.messages.length, 1);
});

test('checkpoint checks ownership again before retransmitting', async (t) => {
  let owned = true;
  const f = await fixture(t, () => {
    owned = false;
    fail('EPIPE');
  });
  await assert.rejects(
    f.upload({
      beforeUpload() {
        if (!owned) throw Error('Ownership changed');
      },
    }),
    /Ownership changed/
  );
  assert.equal(f.messages.length, 1);
});
