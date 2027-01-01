import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { retainCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';
import { digest } from './factory-ui/common.mjs';
import { retainModelFile } from './factory-ui/flow-executor.mjs';
import { deliveryRetro, retroFile } from './flow-retro-fixture.mjs';

const candidate = { revision: 'repair-head', tree: 'repair-tree', clean: true };

function archiveRepair(root, scenario, conflict) {
  const checkout = join(realpathSync(root), 'checkout');
  const output = join(checkout, 'browser');
  const folder = join(root, '.issues/factory-ui/flow-evidence/merge/repair-1');
  mkdirSync(folder, { recursive: true });
  const files = ['before.png', 'after.png', 'browser.log'].map((name) => retroFile(join(output, name), name));
  const index = retroFile(join(output, 'browser-attachments.json'), {
    kind: 'proof-attachments',
    version: 1,
    gaps: [],
    attachments: files.map(({ path, sha256 }) => ({
      path: basename(path),
      source: path,
      sha256,
      revision: candidate.revision,
      tree: candidate.tree,
      ...(basename(path) === 'browser.log' && conflict),
    })),
  });
  files.push(index);
  const result = retroFile(join(output, 'results.json'), {
    candidate,
    output,
    passed: true,
    results: [],
    files: files.map(({ path, sha256 }) => ({ name: basename(path), sha256 })),
    attachmentIndex: scenario.startsWith('listed index')
      ? undefined
      : { path: basename(index.path), sha256: index.sha256 },
  });
  const retained = retainModelFile(
    { checkout },
    folder,
    { key: 'result', label: 'Recorded operation result' },
    result.path
  );
  rmSync(checkout, { recursive: true });
  if (scenario === 'corrupt log') {
    const manifest = JSON.parse(readFileSync(retained.attachmentIndex.path));
    const log = manifest.attachments.find((file) => file.source === files[2].path);
    writeFileSync(join(folder, log.path), 'changed');
  }
  return { files, retained };
}

for (const [scenario, reason, conflict] of [
  ['intact'],
  ['listed index'],
  ['corrupt log', 'digest-mismatch'],
  ['wrong revision', 'different-candidate', { revision: 'other-head' }],
  ['listed index with wrong revision', 'different-candidate', { revision: 'other-head' }],
  ['listed index with wrong tree', 'different-candidate', { tree: 'other-tree' }],
]) {
  test('Close and Retro recover repair attachments after checkout removal, ' + scenario, async (t) => {
    const close = { id: 'close', evidence: [] };
    let files;
    const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
      const repair = archiveRepair(root, scenario, conflict);
      files = repair.files;
      const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
      const deliveryRecord = retroFile(join(directory, 'delivery.json'), {
        testedIssueCandidate: { commit: 'later', tree: 'later-tree' },
        evidence: [repair.retained],
      });
      close.evidence.push(...retainCloseDeliveryRecord(root, directory, { deliveryRecord }));
    });
    const retro = sections('closeDelivery');
    const path = close.evidence.at(-1).path;
    const saved = JSON.parse(readFileSync(path));
    for (const gaps of [saved.gaps, retro.attachmentGaps])
      assert.deepEqual(
        gaps.map((gap) => [gap.source, gap.reason]),
        reason ? [[files[2].path, reason]] : []
      );
    for (const file of files) {
      if (reason && file === files[2]) {
        for (const archive of [saved.attachments, retro.archive])
          assert.ok(!archive.some((item) => item.source === file.path));
        continue;
      }
      const copy = saved.attachments.find((item) => item.source === file.path);
      const exported = retro.archive.find((item) => item.source === file.path);
      for (const entry of [copy, exported]) {
        assert.equal(entry.sha256, file.sha256);
        assert.equal(entry.revision, candidate.revision);
        assert.equal(entry.tree, candidate.tree);
      }
      assert.equal(digest(readFileSync(join(dirname(path), copy.path))), file.sha256);
      assert.equal(digest(readFileSync(exported.exported.path)), file.sha256);
      t.diagnostic(
        JSON.stringify({ name: basename(file.path), sha256: file.sha256, revision: copy.revision, tree: copy.tree })
      );
    }
    assert.match(retro.browser.unavailable, /No focused issue browser replay/);
    t.diagnostic(JSON.stringify({ gaps: retro.attachmentGaps, browser: retro.browser }));
  });
}
