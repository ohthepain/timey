import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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

export async function closeFeatureProofBrowserCheck({ page, project, service, output, candidate, screenshot, runner }) {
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
    matchingWork: { expectedReplay: /Missing/, focusedReplays: [], sourceHead: head },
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
  for (const [name, { focusedReplays, expectedReplay, sourceHead = workHead }] of Object.entries(cases)) {
    const id = '20261202-retained-work-proof-' + name;
    await writeBrowserIssue(service, { id, title: 'Review retained Work proof', body: 'Review the saved delivery.' });
    const workProof = {
      ...receipt.workProof,
      attempts: receipt.workProof.attempts.map((attempt) => ({ ...attempt, head: sourceHead })),
    };
    const deliveryReceipt = retain(
      folder,
      'delivery-' + name + '.json',
      JSON.stringify({ ...receipt, workProof, focusedReplays }),
      'Candidate delivery receipt'
    );
    const flow = service.flows.read(service.flows.selected(id));
    flow.merged = { pr: 91, head, revision: head, url: 'https://github.com/test/fixture/pull/91', deliveryReceipt };
    await service.flows.store.save(flow, flow.revision);
    await page.goto('/?issue=' + id);
    await page.locator('[data-close-issue]').click();
    const dialog = page.getByRole('dialog', { name: 'Close this issue' });
    const rendered = await inspectProof(page, dialog, { head: sourceHead, tree, file, expectedReplay });
    observations[name] = { receipt: deliveryReceipt, focusedReplays, ...rendered };
    if (name === 'absent') await screenshot('close-feature-proof');
    await dialog.locator('#cancel-issue-closure').click();
  }
  const proof = {
    sourceCommit: candidate.revision,
    sourceTree: candidate.tree,
    sourceStatus: candidate.clean ? '' : 'dirty',
    sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    candidate,
    observations: portableObservations(output, observations),
  };
  writeFileSync(join(output, 'close-feature-proof.json'), JSON.stringify(proof, null, 2));
}

function portableAttachment(output, file, transform = (body) => body) {
  const name = 'close-proof-' + basename(file.path);
  try {
    const source = readFileSync(file.path);
    if (digest(source) !== file.sha256) return { name, expectedSha256: file.sha256, reason: 'digest-mismatch' };
    const body = transform(source);
    writeFileSync(join(output, name), body);
    return { path: name, sha256: digest(body), sourceSha256: file.sha256, label: file.label };
  } catch (error) {
    return { name, expectedSha256: file.sha256, reason: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

function portableObservations(output, observations) {
  const keep = (file) => portableAttachment(output, file);
  const replays = (records) => records.map((record) => ({ ...record, log: keep(record.log) }));
  return Object.fromEntries(
    Object.entries(observations).map(([name, observation]) => [
      name,
      {
        ...observation,
        focusedReplays: replays(observation.focusedReplays),
        receipt: portableAttachment(output, observation.receipt, (body) => {
          const receipt = JSON.parse(body);
          const workProof = {
            ...receipt.workProof,
            attempts: receipt.workProof.attempts.map((attempt) => ({
              ...attempt,
              file: keep(attempt.file),
            })),
          };
          return JSON.stringify({ ...receipt, workProof, focusedReplays: replays(receipt.focusedReplays) });
        }),
      },
    ])
  );
}

async function inspectProof(page, dialog, { head, tree, file, expectedReplay }) {
  const section = (name) => dialog.locator('section').filter({ has: page.getByRole('heading', { name }) });
  const revisionText = await section('Delivery revisions').innerText({ timeout: 5000 });
  assert.ok(revisionText.includes(tree));
  assert.match(revisionText, /Later observed checkout.*No verification rerun/);
  const work = section('Retained Work proof');
  const workText = await work.innerText({ timeout: 5000 });
  for (const text of ['Passed', command.join(' '), attemptId, head, tree]) assert.ok(workText.includes(text), text);
  const replayText = await section('Merge replay').innerText();
  assert.ok(replayText.includes(command.join(' ')));
  assert.match(replayText, expectedReplay);
  assert.equal((await dialog.innerText()).includes('Feature replay passed'), expectedReplay.test('Passed'));
  const hostedText = await section('Outstanding hosted proof').innerText();
  assert.ok(hostedText.includes(hosted));
  assert.match(hostedText, /Missing/);
  const href = await work.getByRole('link', { name: file.label }).getAttribute('href');
  const response = await page.request.get(href);
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).content, workLog);
  return { revisionText, workText, replayText, hostedText, href, workLog };
}
