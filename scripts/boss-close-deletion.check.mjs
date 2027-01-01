import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { mixedProofFixture, writeContributionClosure } from './boss-batch.check.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { deleteProjectIssues } from './factory-ui/project-issue-deletion.mjs';
import { retainFlowEvidence } from './factory-ui/stores/flow-evidence.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { createRequire } from 'node:module';
import { captureTutorial } from './capture-tutorial.mjs';
import { reviewBatchContributionClosures } from './factory-ui/flow-group-closure.mjs';
import { digest } from './factory-ui/common.mjs';

async function review(root, batchId, deleted) {
  const service = new FactoryUI(root);
  try {
    const flows = createIssueFlows(service);
    await ensureProjectStores(service, { fresh: true });
    const context = await flows.reviewBossClosure(batchId);
    const { groupProof: proof } = context;
    if (deleted.length === 5) await demonstrateReview(context);
    for (const id of deleted) {
      await assert.rejects(service.projectStores.readIssueReport(id), { code: 'STORE_DELETED' });
      assert.ok(!existsSync(join(root, '.issues/archive', id + '.md')));
    }
    const files = new Map(
      proof.children
        .flatMap((row) => row.requirements.flatMap((req) => req.evidence ?? []))
        .map((file) => [file.sha256, file])
    );
    assert.equal(files.size, 4);
    for (const { issueId, path, sha256 } of [
      ...files.values(),
      proof.deliveryReceipt,
      proof.children[3].deliveryReceipt,
    ]) {
      const { content } = await flows.proofFile(issueId ?? batchId, path, sha256);
      assert.equal(digest(content), sha256);
      await assert.rejects(flows.proofFile(issueId ?? batchId, path, '0'.repeat(64)), /unavailable/);
    }
    return {
      children: proof.children,
      requiresProofConfirmation: proof.requiresProofConfirmation,
      delivered: proof.delivered,
    };
  } finally {
    service.close();
  }
}

function restart({ root, batch }, deleted = []) {
  return JSON.parse(
    execFileSync(process.execPath, [import.meta.filename, 'review', root, batch.issue, ...deleted], {
      encoding: 'utf8',
    })
  );
}

async function archive({ service, children, revision, tree }, nested) {
  const stores = service.projectStores;
  const delivered = { commit: revision, tree };
  const revisions = [
    delivered,
    { ...delivered, commit: 'different-commit' },
    { ...delivered, tree: 'different-tree' },
    delivered,
  ];
  for (const [i, identity] of revisions.entries())
    await writeContributionClosure(stores, children[i].id, identity, 'fixed', 'archive');
  await writeContributionClosure(stores, nested.id, delivered, 'fixed', 'archive');
  await stores.refresh();
}

async function checkDeletion(t) {
  const group = Array.from({ length: 3 }, (_, i) => ({
    id: '20261201T11504541' + i + '-a31330214cddafb0',
    title: 'Nested ' + i,
  }));
  const f = await mixedProofFixture(t, group);
  const { service, flows, children, focusedReplays } = f;
  const log = focusedReplays[0].log;
  const owner = children[3].id;
  const merge = flows.read(flows.selected(owner)).blocks.find((block) => block.kind === 'merge');
  const receipt = merge.attempts[0].result.deliveryReceipt;
  await retainFlowEvidence(service.projectStores, owner, { evidence: [log, receipt] }, 'child-log');
  rmSync(log.path, { force: true });
  rmSync(receipt.path, { force: true });
  const original = JSON.parse(JSON.stringify((await flows.reviewBossClosure(f.batch.issue)).groupProof.children));
  assert.deepEqual(
    original.map((row) => row.id),
    children.map((row) => row.id)
  );
  assert.deepEqual(
    original[0].children.map((row) => row.requirements.map((req) => req.status)),
    group.map(() => ['satisfied', 'unresolved', 'unresolved', 'unresolved'])
  );
  assert.match(original[4].requirements[0].reason, /evidence file is missing/);
  assert.deepEqual(restart(f).children, original);
  t.diagnostic('Restart preserved five contributions and twelve nested verdicts.');
  await archive(f, group[0]);
  const expected = restart(f);
  assert.deepEqual(
    expected.children.map((row) => !!row.acceptedClosure),
    [true, false, false, true, false]
  );
  assert.equal(expected.requiresProofConfirmation, true);
  assert.deepEqual(
    expected.children.map(({ acceptedClosure, ...row }) => row),
    original
  );
  t.diagnostic('Archive preserved outstanding proof and applied Fixed only to matching commit and tree.');
  const deleted = [];
  for (const { id, title } of [children[0], children[1], group[0], children[2], children[3]]) {
    const selected = [{ id, location: 'archive' }];
    const { basis } = await deleteProjectIssues(service, flows, { action: 'preview', selected });
    const { results } = await deleteProjectIssues(service, flows, { action: 'delete', selected, basis });
    assert.deepEqual(results, [{ id, status: 'deleted' }]);
    deleted.push(id);
    const rows = [...expected.children, ...expected.children[0].children];
    rows.find((row) => row.id === id).deleted = true;
    if (id === owner) {
      expected.children[3].deliveryReceipt.issueId = f.batch.issue;
      const requirement = expected.children[3].requirements[0];
      for (const file of [...requirement.evidence, ...requirement.result.evidence]) {
        assert.equal(file.issueId, owner);
        file.issueId = f.batch.issue;
      }
    }
    assert.deepEqual(restart(f, deleted), expected);
    t.diagnostic('Deleted ' + title + ' and verified full review and four attachments after restart.');
  }
}
if (process.argv[2] === 'review')
  process.stdout.write(JSON.stringify(await review(process.argv[3], process.argv[4], process.argv.slice(5))));
else test('Boss Close keeps sealed mixed proof and exact acceptance after permanent project deletion', checkDeletion);

async function demonstrateReview(context) {
  const require = createRequire(import.meta.url);
  const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<dialog style="width:820px;font:16px/1.6 system-ui"><main></main><button></button><aside></aside></dialog>'
    );
    await page.addScriptTag({ path: 'scripts/factory-ui/issue-closure-ui.js' });
    await page.evaluate(async (context) => {
      const dialog = document.querySelector('dialog');
      const ui = window.createIssueClosureDialog({
        dialog,
        panel: dialog.querySelector('main'),
        approve: dialog.querySelector('button'),
        error: dialog.querySelector('aside'),
      });
      await ui.open(() => context, { title: 'Shared delivery' });
    }, context);
    const screen = page.locator('section[aria-labelledby="closure-boss-issues"]');
    const control = screen.locator('summary').filter({ hasText: 'Failed check' }).first();
    await captureTutorial('Factory', [
      {
        screen,
        control,
        instruction: 'Expand Failed check in the batch Close review.',
        expected: 'The deleted contribution still shows its outstanding proof.',
        async act() {
          await control.click();
          const opened = screen.locator('details[open]').filter({ hasText: 'Failed check' });
          assert.match(await opened.innerText(), /Outstanding proof/);
          assert.match(await opened.innerText(), /permanently deleted/);
          assert.equal(await opened.getByText('Open issue').count(), 0);
          assert.ok(await opened.getByText('Proof', { exact: true }).first().isVisible());
          assert.equal(await page.locator('#close-with-unresolved-proof').isChecked(), false);
        },
      },
    ]);
  } finally {
    await browser.close();
  }
}

if (process.argv[2] !== 'review')
  test('Boss Close keeps legacy deletions outstanding and propagates storage and report failures', async () => {
    const delivered = { commit: 'commit', tree: 'tree' };
    const proof = {
      kind: 'boss-batch',
      delivered,
      children: [{ id: 'removed', acceptedClosure: { delivered }, requirements: [{ status: 'unresolved' }] }],
    };
    const review = (readIssueReport) => reviewBatchContributionClosures({ readIssueReport }, proof);
    for (const code of ['STORE_UNAVAILABLE', 'STORE_CORRUPT']) {
      await assert.rejects(
        review(async () => {
          throw Object.assign(Error(code), { code });
        }),
        { code }
      );
    }
    await assert.rejects(
      review(async () => ({ location: 'archive', report: '---\nclosure: [\n---\n' })),
      { name: 'YAMLParseError' }
    );
    for (const code of ['STORE_DELETED', 'STORE_ISSUE_MISSING']) {
      const result = await review(async () => {
        throw Object.assign(Error(code), { code });
      });
      assert.equal(result.children[0].acceptedClosure, undefined);
      assert.equal(result.requiresProofConfirmation, true);
    }
  });
