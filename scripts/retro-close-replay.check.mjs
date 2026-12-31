import assert from 'node:assert/strict';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { retainCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';
import { deliveryRetro, retroFile } from './flow-retro-fixture.mjs';

function replay(directory, head, tree, files = []) {
  const results = retroFile(join(directory, head + '.json'), {
    passed: true,
    candidate: { revision: head, tree, clean: true },
    results: [{ name: head, passed: true }],
  });
  const log = retroFile(join(directory, head + '.log'), head + ' passed');
  return { candidate: { head, tree }, exit: 0, results, log, files };
}

async function standaloneClose(t, corrupt) {
  const close = { id: 'close-attempt', evidence: [] };
  const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
    const evidence = join(realpathSync(root), '.issues/factory-ui/flow-evidence');
    const original = join(evidence, 'merge');
    const screenshot = retroFile(join(original, 'screen.png'), 'final screenshot');
    const candidate = { commit: 'final', tree: 'delivered-tree' };
    const delivered = { commit: 'merged', tree: candidate.tree };
    const deliveryReceipt = retroFile(join(original, 'delivery-receipt.json'), {
      candidate,
      delivered,
      browserReplays: [
        replay(original, 'earlier', 'old-tree'),
        replay(original, candidate.commit, candidate.tree, [screenshot]),
      ],
    });
    const deliveryRecord = retroFile(join(original, 'merged-delivery.json'), {
      testedIssueCandidate: candidate,
      delivered,
      deliveryReceipt,
    });
    const retained = retainCloseDeliveryRecord(root, join(evidence, close.id), { deliveryRecord });
    close.evidence.push(...retained);
    rmSync(original, { recursive: true });
    if (corrupt) writeFileSync(retained.find((file) => file.sha256 === screenshot.sha256).path, 'changed');
  });
  return sections('closeDelivery');
}

test('Retro recovers the delivered standalone replay and attachments from Close', async (t) => {
  const { browser, proofRevisions } = await standaloneClose(t, false);
  const [earlier, final] = proofRevisions.items.filter((item) => item.kind === 'browser');
  assert.equal(earlier.status, 'passed');
  assert.equal(earlier.finalCandidate, false);
  assert.equal(final.finalCandidate, true);
  assert.deepEqual(browser.candidate, { head: 'final', tree: 'delivered-tree' });
  assert.equal(JSON.parse(readFileSync(browser.results.path)).candidate.revision, 'final');
  assert.equal(readFileSync(browser.log.path, 'utf8'), 'final passed');
  assert.equal(readFileSync(browser.files[0].path, 'utf8'), 'final screenshot');
});

test('Retro reports a corrupt Close attachment without crediting the earlier replay', async (t) => {
  const { browser, proofRevisions } = await standaloneClose(t, true);
  const [earlier, final] = proofRevisions.items.filter((item) => item.kind === 'browser');
  assert.equal(earlier.status, 'passed');
  assert.equal(earlier.finalCandidate, false);
  assert.equal(final.finalCandidate, false);
  assert.equal(final.attachmentGaps[0].status, 'digest-mismatch');
  assert.match(final.attachmentGaps[0].file.path, /screen\.png$/);
  assert.match(proofRevisions.deliveryReplayGap, /delivered tree/);
  assert.ok(browser.unavailable);
  assert.equal(browser.candidate, undefined);
});
