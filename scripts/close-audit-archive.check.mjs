import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inspectCloseDeliveryRecord, retainCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';
import { digest } from './factory-ui/common.mjs';

test('Close archives Fallow source paths as report data and checks proof attachments', (t) => {
  const root = mkdtempSync(join(process.cwd(), '.issues/close-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = join(root, '.issues');
  const archive = join(storage, 'archive');
  mkdirSync(archive, { recursive: true });
  const audit = {
    kind: 'audit',
    command: 'audit',
    complexity: { css_analytics: { files: [{ path: 'src/editor.css' }] } },
  };
  const report = {
    fallow: '3.35.0',
    files: ['config/settings.json'],
    baseline: { audit },
    comparison: { audit },
  };
  const proof = { report, files: ['retained.log', { path: 'missing.png' }] };
  writeFileSync(join(storage, 'proof.json'), JSON.stringify(proof));
  writeFileSync(join(storage, 'retained.log'), 'Verified audit');
  const path = join(storage, 'delivery.json');
  const delivery = JSON.stringify({ proof: join(storage, 'proof.json') });
  writeFileSync(path, delivery);
  const deliveryRecord = { path, sha256: digest(delivery) };
  const saved = retainCloseDeliveryRecord(root, archive, { deliveryRecord });
  const { attachments, gaps } = inspectCloseDeliveryRecord(saved.at(-1).path);
  assert.deepEqual(
    gaps.map(({ reference, reason }) => [reference, reason]),
    [['missing.png', 'missing']]
  );
  const read = (name) => {
    const entry = attachments.find(({ source }) => source === join(storage, name));
    assert.equal(entry.status, 'verified');
    return readFileSync(join(archive, entry.path), 'utf8');
  };
  assert.deepEqual(JSON.parse(read('proof.json')).report, report);
  assert.equal(read('retained.log'), 'Verified audit');
});
