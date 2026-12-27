import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { collectEvidence } from './factory-ui/stores/evidence.mjs';
import { writeDiscussionEvidence } from './factory-ui/discussion-evidence.mjs';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';

const issueId = '20261224T172943499-5ad961db07f41249';
const log = 'repair-2-command-3.log';
const attachment = 'merge-repair-1-attachment-6-evidence-0.txt';

function fixture(t) {
  const output = join(process.cwd(), '.issues/evidence');
  mkdirSync(output, { recursive: true });
  const root = realpathSync(mkdtempSync(join(output, 'artifact-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = { root };
  const ctx = {
    issue: { source_issue: issueId, source_attempt: 'attempt' },
    snapshot: { checkout: root },
    block: {},
    attempt: {},
    signal: new AbortController().signal,
  };
  const folder = join(root, '.issues/factory-ui/flow-evidence/attempt');
  const flow = (evidence) => ({
    issueId,
    blocks: [],
    retiredBlocks: [{ attempts: [{ id: 'attempt', evidence }, { id: 'other' }] }],
  });
  function save(evidence) {
    const dir = join(root, '.issues/flows', issueId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'flow.json'), JSON.stringify(flow(evidence)));
  }
  const local = investigationLocalEvidence(service, ctx);
  const read = (input) => local.invoke('factory_investigation_artifacts', { issueId, ...input });
  return { folder, service, save, flow, read };
}

test('Retro index and section digests bind nested evidence to the linked attempt', async (t) => {
  const { service, save, read } = fixture(t);
  assert.equal((await read()).status, 'missing');
  const directory = join(service.root, '.issues/factory-ui/flow-evidence/retro-example');
  const write = (name, content) => writeDiscussionEvidence(directory, name, content);
  const file = write(attachment, 'visible\npassword="do not reveal"\nBearer PRIVATE');
  const section = write('mergeRepairs.json', JSON.stringify([{ failure: { evidence: [file] } }]));
  const index = write('index.json', JSON.stringify({ sections: { mergeRepairs: section } }));
  save([{ ...index, key: 'retro-input' }]);
  const parents = [];
  for (const name of ['index.json', 'mergeRepairs.json', attachment]) {
    const {
      artifacts: [item],
    } = await read({ parents });
    assert.equal(item.name, name);
    parents.push(item.artifactId);
  }
  const query = { artifactId: parents.pop(), parents };
  const result = await read(query);
  assert.match(result.text, /visible/);
  assert.doesNotMatch(result.text, /reveal|PRIVATE/);
  write('mergeRepairs.json', '{}');
  assert.deepEqual(await read(query), { status: 'corrupt' });
  await assert.rejects(read({ issueId: 'unlinked' }), /linked source issue/);
  await assert.rejects(read({ attemptId: 'other' }), /linked source attempt/);
  await assert.rejects(read({ path: file.path }));
});

test('local pages redact before slicing, reject links and withhold oversized or missing bytes', async (t) => {
  const { folder, save, read } = fixture(t);
  const files = Array.from({ length: 21 }, (_, i) =>
    writeDiscussionEvidence(folder, i + '.log', 'a'.repeat(16380) + ' token=private123\nend')
  );
  save(files);
  const first = await read();
  assert.equal(first.status, 'truncated');
  const {
    artifacts: [{ artifactId }],
  } = await read({ offset: first.nextOffset });
  const part = await read({ artifactId });
  const rest = await read({ artifactId, offset: part.nextOffset });
  assert.equal(rest.status, 'available');
  assert.doesNotMatch(part.text + rest.text, /private123/);
  const path = files.at(-1).path;
  writeFileSync(path, Buffer.alloc(4 * 1024 * 1024 + 1));
  assert.deepEqual(await read({ artifactId }), { status: 'truncated' });
  rmSync(path);
  assert.deepEqual(await read({ artifactId }), { status: 'missing' });
  symlinkSync(files[0].path, path);
  assert.deepEqual(await read({ artifactId }), { status: 'corrupt' });
});

test('shared reads verify owner and content, respect release markers and do not materialize files', async (t) => {
  const { service, flow, read, folder } = fixture(t);
  const body = Buffer.from('shared diagnostic');
  const { path, sha256 } = writeDiscussionEvidence(folder, log, body);
  const source = flow([{ path, sha256 }]);
  const manifest = await collectEvidence({
    root: service.root,
    originId: issueId,
    flow: source,
    artifacts: { put: async ({ body }) => ({ sha256, bytes: body.length }) },
  });
  const [file] = manifest.files;
  file.attemptIds = ['attempt'];
  rmSync(path);
  const records = new Map([
    ['flows/' + issueId, source],
    ['evidence/' + issueId, manifest],
  ]);
  let bytes = body;
  service.projectStores = {
    coordination: { get: async (key) => (records.has(key) ? { value: records.get(key) } : undefined) },
    issueArtifacts: async (owner) => {
      assert.equal(owner, issueId);
      return {
        get: async (ref) => {
          assert.equal(ref.sha256, sha256);
          return bytes;
        },
      };
    },
  };
  const {
    artifacts: [item],
  } = await read();
  assert.equal(item.name, log);
  const query = { artifactId: item.artifactId };
  assert.equal((await read(query)).text, body.toString());
  bytes = Buffer.from('unexpected');
  assert.deepEqual(await read(query), { status: 'corrupt' });
  bytes = body;
  file.attemptIds = ['another'];
  assert.deepEqual(await read(query), { status: 'corrupt' });
  records.set('artifact-releases/' + issueId + '/' + inputDigest([path, sha256]), { path, sha256 });
  assert.deepEqual(await read(query), { status: 'expired' });
});
