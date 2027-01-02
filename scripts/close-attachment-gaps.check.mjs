import { gitFixture } from './git-fixture.mjs';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { exportCloseReplayAttachments, retainCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';
import { digest } from './factory-ui/common.mjs';
import { deliveryRetro, retroFile } from './flow-retro-fixture.mjs';

test('Close and Retro count each distinct attachment gap once across overlapping proof archives', async (t) => {
  const close = { id: 'close-attempt', evidence: [] };
  const missing = {
    source: 'lost.log',
    sha256: digest('lost'),
    revision: 'one',
    parent: 'proof.json',
    reason: 'missing',
  };
  const expected = [
    missing,
    { ...missing, source: 'other.log' },
    { ...missing, sha256: digest('other') },
    { ...missing, revision: 'two' },
    { ...missing, parent: 'other.json' },
    { ...missing, reason: 'permission-denied' },
  ];
  const body = 'retained proof';
  let savedFile;
  const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
    const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
    savedFile = retroFile(join(directory, 'saved.log'), body);
    const attachments = [{ path: 'saved.log', source: savedFile.path, sha256: savedFile.sha256, revision: 'one' }];
    const archive = (name, gaps) =>
      retroFile(join(directory, name), { kind: 'proof-attachments', version: 1, attachments, gaps });
    const evidence = [
      archive('first.json', expected),
      archive('second.json', [Object.fromEntries(Object.entries(missing).reverse())]),
    ];
    const deliveryRecord = retroFile(join(directory, 'delivery.json'), { evidence });
    close.evidence.push(...retainCloseDeliveryRecord(root, directory, { deliveryRecord }));
  });
  const { manifest, attachmentGaps, archive } = sections('closeDelivery');
  const directory = dirname(manifest.path);
  const saved = JSON.parse(readFileSync(manifest.path));
  const attempts = JSON.parse(readFileSync(join(directory, 'attempts-attachments.json')));
  t.diagnostic(
    JSON.stringify({ close: saved.gaps.length, summary: attachmentGaps.length, attempts: attempts.gaps.length })
  );
  for (const gaps of [saved.gaps, attachmentGaps, attempts.gaps]) assert.deepEqual(gaps, expected);
  const original = archive.find(({ source }) => source === savedFile.path);
  for (const record of [saved, attempts]) {
    const retained = record.attachments.filter(({ source }) => source === savedFile.path);
    assert.equal(retained.length, 1);
    assert.equal(retained[0].sha256, digest(body));
    assert.equal(retained[0].revision, 'one');
    const path = record === saved ? original.exported.path : join(directory, retained[0].path);
    assert.equal(readFileSync(path, 'utf8'), body);
  }
});

test('Close replay merges a fresh missing reference with the same archived gap', (t) => {
  const { root } = gitFixture(t, 'close-replay-');
  const directory = join(root, '.issues', 'replay');
  const delivered = { commit: 'one', tree: 'tree' };
  const log = join(directory, 'missing.log');
  const gap = { source: log, reason: 'missing' };
  const result = { authorizationId: 'replay', log };
  const refreshed = exportCloseReplayAttachments(
    root,
    directory,
    { delivered, gaps: [gap] },
    { delivered, requirements: [{ result }] }
  );
  assert.deepEqual(JSON.parse(JSON.stringify(refreshed.gaps)), [gap]);
});

for (const scenario of [
  'valid',
  'same name beside proof',
  'missing with same name',
  'digest fallback',
  'digest-mismatch',
  'outside',
]) {
  test(`Close and Retro archive embedded browser output: ${scenario}`, async (t) => {
    const close = { id: 'close-attempt', evidence: [] };
    const candidate = { revision: 'browser', tree: 'browser-tree' };
    const expected = [];
    const reasons = [];
    let missingScreen;
    let unrelated;
    const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
      const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
      const checkout = join(root, 'checkout');
      const output = join(checkout, 'browser');
      const screen = retroFile(join(output, 'screen.png'), 'browser screenshot');
      const log = retroFile(join(output, 'runner.log'), 'passed');
      const index = retroFile(join(output, 'browser-attachments.json'), {
        kind: 'proof-attachments',
        version: 1,
        attachments: [{ path: 'runner.log', sha256: log.sha256 }],
        gaps: [],
      });
      const ordered = {
        candidate,
        output,
        screenshot: 'screen.png',
        log: { path: 'runner.log', sha256: log.sha256 },
        attachmentIndex: { path: 'browser-attachments.json', sha256: index.sha256 },
      };
      const besideProof = join(checkout, 'screen.png');
      if (scenario === 'same name beside proof' || scenario === 'missing with same name')
        unrelated = retroFile(besideProof, 'unrelated');
      if (scenario === 'digest fallback') {
        ordered.screenshot = { path: 'screen.png', sha256: screen.sha256 };
        expected.push(retroFile(besideProof, readFileSync(screen.path, 'utf8')));
        rmSync(screen.path);
      } else if (scenario === 'missing with same name') {
        missingScreen = screen.path;
        rmSync(screen.path);
        reasons.push('missing');
      } else if (scenario === 'outside') {
        ordered.screenshot = retroFile(join(root, 'private.png'), 'private').path;
        reasons.push('The attachment is outside issue storage.');
      } else expected.push(screen);
      if (scenario === 'digest-mismatch') {
        ordered.attachmentIndex.sha256 = digest('wrong');
        reasons.push('digest-mismatch');
      } else expected.push(index);
      expected.push(log);
      const file = retroFile(join(checkout, 'grouping-proof.json'), { ordered });
      const deliveryRecord = retroFile(join(directory, 'delivery.json'), { workProof: { attempts: [{ file }] } });
      close.evidence.push(...retainCloseDeliveryRecord(root, directory, { checkout, deliveryRecord }));
      rmSync(checkout, { recursive: true });
    });
    const { manifest, archive, attachmentGaps } = sections('closeDelivery');
    const saved = JSON.parse(readFileSync(manifest.path));
    if (unrelated) {
      for (const files of [saved.attachments, archive])
        assert.ok(
          !files.some((item) => item.source === unrelated.path || item.sha256 === unrelated.sha256),
          'unrelated screenshot retained'
        );
    }
    for (const gaps of [saved.gaps, attachmentGaps]) {
      assert.deepEqual(
        gaps.map((gap) => gap.reason),
        reasons
      );
      if (missingScreen) assert.equal(gaps[0].source, missingScreen);
    }
    for (const { path, sha256 } of expected) {
      const copy = saved.attachments.find((item) => item.source === path);
      assert.ok(copy, path);
      assert.equal(copy.sha256, sha256);
      assert.equal(copy.revision, candidate.revision);
      assert.equal(copy.tree, candidate.tree);
      assert.equal(digest(readFileSync(join(dirname(close.evidence.at(-1).path), copy.path))), sha256);
      const exported = archive.find((item) => item.source === path);
      assert.equal(digest(readFileSync(exported.exported.path)), sha256);
    }
  });
}
