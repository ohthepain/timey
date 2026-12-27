import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { retainCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';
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
  const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
    const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
    const file = retroFile(join(directory, 'saved.log'), body);
    const attachments = [{ path: 'saved.log', source: file.path, sha256: file.sha256, revision: 'one' }];
    const archive = (name, gaps) =>
      retroFile(join(directory, name), { kind: 'proof-attachments', version: 1, attachments, gaps });
    const evidence = [
      archive('first.json', expected),
      archive('second.json', [Object.fromEntries(Object.entries(missing).reverse())]),
    ];
    const deliveryRecord = retroFile(join(directory, 'delivery.json'), { evidence });
    close.evidence.push(...retainCloseDeliveryRecord(root, directory, { deliveryRecord }));
  });
  const { manifest, attachmentGaps } = sections('closeDelivery');
  const directory = dirname(manifest.path);
  const saved = JSON.parse(readFileSync(manifest.path));
  const attempts = JSON.parse(readFileSync(join(directory, 'attempts-attachments.json')));
  t.diagnostic(
    JSON.stringify({ close: saved.gaps.length, summary: attachmentGaps.length, attempts: attempts.gaps.length })
  );
  for (const gaps of [saved.gaps, attachmentGaps, attempts.gaps]) assert.deepEqual(gaps, expected);
  for (const record of [saved, attempts]) {
    const retained = record.attachments.filter(({ source }) => source.endsWith('/saved.log'));
    assert.equal(retained.length, 1);
    assert.equal(retained[0].sha256, digest(body));
    assert.equal(retained[0].revision, 'one');
    assert.equal(readFileSync(join(directory, retained[0].path), 'utf8'), body);
  }
});
