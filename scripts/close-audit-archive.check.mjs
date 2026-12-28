import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  inspectCloseDeliveryRecord,
  retainCloseDeliveryRecord,
  retainProofAttachments,
} from './factory-ui/close-delivery-record.mjs';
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
  const files = ['package.json', 'fixtures/repository.json'];
  const report = {
    fallow: '3.35.0',
    files,
    prePush: { checkpoint: 'push', files, audit, log: 'retained.log' },
    baseline: { audit },
    comparison: { audit },
  };
  const proof = { report, files: [{ path: 'missing.png' }] };
  writeFileSync(join(storage, 'proof.json'), JSON.stringify(proof));
  writeFileSync(join(storage, 'retained.log'), 'Verified audit');
  const path = join(storage, 'delivery.json');
  const delivery = JSON.stringify({ proof: join(storage, 'proof.json') });
  writeFileSync(path, delivery);
  const deliveryRecord = { path, sha256: digest(delivery) };
  const index = retainProofAttachments(root, undefined, storage, 'work.json', JSON.parse(delivery));
  const work = JSON.parse(readFileSync(index.path));
  assert.deepEqual(
    work.gaps.map(({ reference }) => reference),
    ['missing.png']
  );
  assert.equal(work.attachments.find(({ reference }) => reference === 'retained.log').sha256, digest('Verified audit'));
  const saved = retainCloseDeliveryRecord(root, archive, { deliveryRecord });
  const { attachments, gaps } = inspectCloseDeliveryRecord(saved.at(-1).path);
  assert.deepEqual(
    gaps.map(({ reference, reason }) => [reference, reason]),
    [['missing.png', 'missing']]
  );
  const read = (name) => {
    const entry = attachments.find(({ source }) => source === join(storage, name));
    assert.equal(entry.sha256, digest(readFileSync(join(storage, name))));
    assert.equal(entry.status, 'verified');
    return readFileSync(join(archive, entry.path), 'utf8');
  };
  assert.deepEqual(JSON.parse(read('proof.json')).report, report);
  assert.equal(read('retained.log'), 'Verified audit');
});

test('Close resolves embedded replay files in their own output and reopens retained Work proof without the checkout', (t) => {
  const root = mkdtempSync(join(process.cwd(), '.issues/close-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = join(root, '.issues');
  const checkout = join(root, 'checkout');
  const output = join(checkout, 'browser');
  const sibling = join(checkout, 'other-browser');
  const reports = join(checkout, 'reports');
  const archive = join(storage, 'archive');
  for (const folder of [output, sibling, reports, archive]) mkdirSync(folder, { recursive: true });
  const candidate = { revision: 'replay', tree: 'replay-tree' };
  const log = { path: 'runner.log', sha256: digest('passed') };
  writeFileSync(join(output, 'screen.png'), 'first');
  writeFileSync(join(sibling, 'screen.png'), 'second');
  writeFileSync(join(output, log.path), 'passed');
  writeFileSync(join(output, 'changed.png'), 'changed');
  const outside = join(root, 'outside.log');
  writeFileSync(outside, 'private');
  const report = join(reports, 'combined.json');
  writeFileSync(
    report,
    JSON.stringify({
      'header-candidate': {
        candidate,
        output,
        files: ['screen.png', log, log, 'absent.png', { path: 'changed.png', sha256: digest('original') }, outside],
      },
      other: { candidate, output: sibling, screenshot: 'screen.png' },
      duplicate: { candidate, evidence: { path: join(output, log.path), sha256: log.sha256 } },
    })
  );
  const proof = { proof: report, revision: 'enclosing' };
  const index = retainProofAttachments(root, checkout, storage, 'work.json', proof);
  function close(record) {
    const path = join(storage, 'delivery.json');
    const bytes = JSON.stringify(record);
    writeFileSync(path, bytes);
    const saved = retainCloseDeliveryRecord(root, archive, {
      checkout,
      deliveryRecord: { path, sha256: digest(bytes) },
    });
    const { attachments, gaps } = inspectCloseDeliveryRecord(saved.at(-1).path);
    assert.deepEqual(
      gaps.map(({ reference, reason }) => [reference, reason]),
      [
        ['absent.png', 'missing'],
        ['changed.png', 'digest-mismatch'],
        [outside, 'The attachment is outside issue storage.'],
      ]
    );
    const screens = attachments.filter(({ reference }) => reference === 'screen.png');
    assert.deepEqual(
      screens.map(({ sha256 }) => sha256),
      [digest('first'), digest('second')]
    );
    const copies = attachments.filter(({ sha256 }) => sha256 === log.sha256);
    assert.equal(copies.length, 1);
    const [copy] = copies;
    assert.equal(copy.status, 'verified');
    assert.equal(copy.revision, candidate.revision);
    assert.equal(copy.tree, candidate.tree);
    assert.equal(readFileSync(join(archive, copy.path), 'utf8'), 'passed');
  }
  close(proof);
  rmSync(checkout, { recursive: true });
  close({ evidence: index });
});
