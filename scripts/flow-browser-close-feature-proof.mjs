import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, git } from './factory-ui/common.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';

const command = ['node', '--test', 'scripts/store-git-transaction.check.mjs'];
const workLog = 'All eight fixture tests passed.\n';
const hosted = 'Open the actual hosted project and confirm the workflow.';
const attemptId = 'retained-work-attempt';

function retain(folder, name, bytes, label) {
  const path = join(folder, name);
  writeFileSync(path, bytes);
  return { path, sha256: digest(bytes), label };
}

export async function closeFeatureProofBrowserCheck({ page, project, service, output, candidate, screenshot }) {
  const folder = join(project, '.issues', 'close-feature-proof');
  mkdirSync(folder, { recursive: true });
  const head = git(project, 'rev-parse', 'HEAD');
  const tree = git(project, 'rev-parse', 'HEAD^{tree}');
  const workHead = git(project, 'rev-parse', 'recent');
  const file = retain(folder, 'work.log', workLog, 'Work fixture log');
  const log = retain(folder, 'merge.log', 'Focused replay passed.\n', 'Merge fixture log');
  const receipt = {
    candidate: { commit: head, tree },
    workProof: {
      attempts: [{ attemptId, head: workHead, tree, status: 'retained', focusedTests: [command], file }],
      hostedProof: [{ check: hosted, status: 'missing', attemptId, head: workHead, tree }],
    },
  };
  const observations = {};
  const cases = {
    absent: { expectedReplay: /Missing/, focusedReplays: [] },
    wrongCommit: { expectedReplay: /Missing/, focusedReplays: [replay(workHead, tree)] },
    wrongTree: {
      expectedReplay: /Missing/,
      focusedReplays: [replay(head, git(project, 'mktree'))],
    },
    exact: { expectedReplay: /Passed/, focusedReplays: [replay(head, tree)] },
  };
  function replay(head, tree) {
    return { candidate: { head, tree }, command, exit: 0, log };
  }
  for (const [name, { focusedReplays, expectedReplay }] of Object.entries(cases)) {
    const id = '20261202-retained-work-proof-' + name;
    await writeBrowserIssue(service, { id, title: 'Review retained Work proof', body: 'Review the saved delivery.' });
    const deliveryReceipt = retain(
      folder,
      'delivery-' + name + '.json',
      JSON.stringify({ ...receipt, focusedReplays }),
      'Candidate delivery receipt'
    );
    const flow = service.flows.read(service.flows.selected(id));
    flow.merged = { pr: 91, head, revision: head, url: 'https://github.com/test/fixture/pull/91', deliveryReceipt };
    await service.flows.store.save(flow, flow.revision);
    await page.goto('/?issue=' + id);
    await page.locator('[data-close-issue]').click();
    const dialog = page.getByRole('dialog', { name: 'Close this issue' });
    const rendered = await inspectProof(page, dialog, { head: workHead, tree, file, expectedReplay });
    observations[name] = { receipt: deliveryReceipt, focusedReplays, ...rendered };
    if (name === 'absent') await screenshot('close-feature-proof');
    await dialog.locator('#cancel-issue-closure').click();
  }
  writeFileSync(join(output, 'close-feature-proof.json'), JSON.stringify({ candidate, observations }, null, 2));
}

async function inspectProof(page, dialog, { head, tree, file, expectedReplay }) {
  const section = (name) => dialog.locator('section').filter({ has: page.getByRole('heading', { name }) });
  const work = section('Retained Work proof');
  const workText = await work.innerText({ timeout: 5000 });
  for (const text of ['Passed', command.join(' '), attemptId, head, tree]) assert.ok(workText.includes(text), text);
  const replayText = await section('Merge replay').innerText();
  assert.ok(replayText.includes(command.join(' ')));
  assert.match(replayText, expectedReplay);
  const hostedText = await section('Outstanding hosted proof').innerText();
  assert.ok(hostedText.includes(hosted));
  assert.match(hostedText, /Missing/);
  const href = await work.getByRole('link', { name: file.label }).getAttribute('href');
  const response = await page.request.get(href);
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).content, workLog);
  return { workText, replayText, hostedText, href, workLog };
}
