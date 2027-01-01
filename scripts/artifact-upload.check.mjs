import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { projectFlowFixture } from './project-flow-fixture.mjs';

const body = 'publication evidence';
async function publish(t, failure) {
  let ref;
  const { flows, project, id, root } = await projectFlowFixture(t, async () => {
    ref = await store.put({ body });
    return { summary: 'Uploaded evidence' };
  });
  const store = await openArtifactStore(
    { id: 'mock', kind: 's3', bucket: 'fixture-bucket', region: 'us-east-1' },
    {
      projectId: 'fixture',
      root,
      s3Client: {
        async send(command) {
          assert.equal(command.constructor.name, 'PutObjectCommand');
          assert.equal(command.input.Body.toString(), body);
          if (failure) throw Object.assign(Error('private-credential'), failure);
          return {};
        },
      },
    }
  );
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const block = makeBlock('publish', ['request']);
  flow.blocks.push(block);
  const saved = await flows.store.save(flow, flow.revision);
  await flows.start(
    issue,
    saved,
    { blockId: block.id, action: 'start', confirmed: true },
    flows.catalog.read().entries,
    'play'
  );
  await flows.active.get(id).task;
  const attempt = (await project.readIssue(id)).flow.blocks.find((item) => item.id === block.id).attempts.at(-1);
  t.diagnostic(attempt.status + ' ' + attempt.summary);
  return { attempt, ref };
}

for (const code of ['EPIPE', 'ETIMEDOUT', 'RequestTimeout', 'AccessDenied']) {
  test('Publish PR saves upload guidance for ' + code, async (t) => {
    const denied = code === 'AccessDenied';
    const delay = denied ? 0 : 123;
    const { attempt } = await publish(t, {
      ...(code.startsWith('E') ? { code } : { name: code }),
      $metadata: { attempts: 3, totalRetryDelay: delay, requestId: 'private-credential' },
    });
    assert.equal(attempt.status, 'blocked');
    assert.doesNotMatch(JSON.stringify(attempt), /private-credential/);
    assert.match(attempt.summary, /artifact upload/i);
    assert.ok(attempt.summary.includes(code));
    assert.match(attempt.summary, /attempts: 3/i);
    assert.match(attempt.summary, new RegExp('total retry delay: ' + delay + ' ms', 'i'));
    if (denied) assert.match(attempt.summary, /permission|authoriz/i);
    else {
      assert.match(attempt.summary.replace(code, ''), /connection|timed out|timeout/i);
      assert.match(attempt.summary, /retry\b(?! delay)/i);
      assert.doesNotMatch(attempt.summary, /permission/i);
    }
  });
}

for (const failure of ['SlowDown', 'ServiceUnavailable', 429, 503]) {
  const httpOnly = typeof failure === 'number';
  const expected = httpOnly ? 'HTTP_' + failure : failure;
  test('Publish PR recommends retry for ' + expected, async (t) => {
    const { attempt } = await publish(t, {
      ...(!httpOnly && { name: failure }),
      $metadata: {
        ...(httpOnly && { httpStatusCode: failure }),
        attempts: 4,
        totalRetryDelay: 321,
        requestId: 'private-credential',
      },
    });
    assert.equal(attempt.status, 'blocked');
    assert.doesNotMatch(JSON.stringify(attempt), /private-credential/);
    assert.match(attempt.summary, /artifact upload/i);
    assert.match(attempt.summary, /\bwait\b|\bretry\b(?! delay)/i);
    assert.doesNotMatch(attempt.summary, /configur|permission/i);
    assert.ok(attempt.summary.includes(expected));
    assert.match(attempt.summary, /attempts: 4/i);
    assert.match(attempt.summary, /total retry delay: 321 ms/i);
  });
}

test('Publish PR omits unsafe retry fields and keeps the available count', async (t) => {
  const { attempt } = await publish(t, {
    code: 'EPIPE',
    $metadata: { attempts: 1, totalRetryDelay: 'private-credential' },
  });
  assert.equal(attempt.status, 'blocked');
  assert.match(attempt.summary, /attempts: 1/i);
  assert.doesNotMatch(JSON.stringify(attempt), /private-credential|total retry delay/i);
});

test('Publish PR completes with the uploaded artifact reference', async (t) => {
  const { attempt, ref } = await publish(t);
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.summary, 'Uploaded evidence');
  const sha256 = createHash('sha256').update(body).digest('hex');
  assert.deepEqual(ref, {
    storeId: 'mock',
    key: 'fixture/sha256/' + sha256,
    sha256,
    bytes: Buffer.byteLength(body),
    mediaType: 'application/octet-stream',
  });
});
