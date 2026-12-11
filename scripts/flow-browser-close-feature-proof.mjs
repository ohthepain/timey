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
    const dialog = await openClose(page, service, flow);
    const revisionText = await inspectRevisionProof(dialog, { head, tree, replay: focusedReplays[0] });
    const rendered = await inspectProof(page, dialog, { head: sourceHead, tree, file, expectedReplay });
    observations[name] = { receipt: deliveryReceipt, focusedReplays, revisionText, ...rendered };
    if (name === 'absent') await screenshot('close-feature-proof');
    await dialog.locator('#cancel-issue-closure').click();
  }
  const bossChildProof = await inspectBossChildProof({ page, service, project, folder, screenshot });
  const proof = {
    sourceCommit: candidate.revision,
    sourceTree: candidate.tree,
    sourceStatus: candidate.clean ? '' : 'dirty',
    sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    candidate,
    observations: portableObservations(output, observations),
    bossChildProof,
  };
  writeFileSync(join(output, 'close-feature-proof.json'), JSON.stringify(proof, null, 2));
}

async function inspectBossChildProof({ page, service, project, folder, screenshot }) {
  const id = '20261206-close-boss-child-proof';
  const contributionId = '20261206-boss-proof-contribution';
  const childId = '20261206-boss-proof-child';
  const tree = git(project, 'mktree');
  const tested = { commit: git(project, 'commit-tree', tree, '-m', 'Earlier tested fixture'), tree };
  const delivered = { commit: git(project, 'rev-parse', 'HEAD'), tree: git(project, 'rev-parse', 'HEAD^{tree}') };
  const retained = retain(folder, 'child-work.log', workLog, 'Child Work log');
  const contributionReceipt = retain(folder, 'contribution-receipt.json', JSON.stringify({ candidate: tested }));
  const bossContributions = [
    {
      id: contributionId,
      title: 'Group contribution',
      deliveryReceipt: contributionReceipt,
      requirements: [],
      children: [
        {
          id: childId,
          title: 'Recheck child behavior',
          requirements: [{ check: command.join(' '), command, candidate: tested, attemptId, evidence: [retained] }],
        },
      ],
    },
  ];
  const deliveryReceipt = retain(
    folder,
    'batch-receipt.json',
    JSON.stringify({ candidate: tested, delivered, bossContributions })
  );
  await writeBrowserIssue(service, {
    id: contributionId,
    title: 'Group contribution',
    body: 'Review the contribution.',
  });
  await writeBrowserIssue(service, { id, title: 'Review repaired Boss delivery', body: 'Review the saved delivery.' });
  const flow = service.flows.read(service.flows.selected(id));
  flow.bossBatch = id;
  flow.bossContributions = bossContributions;
  flow.merged = {
    pr: 92,
    head: tested.commit,
    revision: delivered.commit,
    batchDelivery: { tested, merge: delivered, revision: delivered.commit, branch: 'dev' },
    deliveryReceipt,
  };
  const dialog = await openClose(page, service, flow);
  const text = await inspectIntegratedIssue(dialog, retained.label, [tested.commit, tested.tree, attemptId]);
  const deliveryText = await inspectBossRevisions(dialog, tested, delivered);
  const hrefs = {};
  for (const name of ['Contribution receipt', 'Batch delivery receipt', retained.label]) {
    hrefs[name] = await dialog.getByRole('link', { name, exact: true }).getAttribute('href');
    assert.equal((await page.request.get(hrefs[name])).status(), 200);
  }
  assert.equal(await dialog.getByRole('checkbox', { name: 'Close with outstanding child proof' }).isVisible(), true);
  await screenshot('close-boss-child-proof');
  await dialog.locator('#cancel-issue-closure').click();
  return { id, contributionId, childId, tested, delivered, text, deliveryText, hrefs };
}

async function inspectIntegratedIssue(dialog, logLabel, identity) {
  const integrated = proofSection(dialog, 'Integrated issues');
  const contribution = integrated.locator('summary').filter({ hasText: 'Group contribution' });
  const child = integrated.locator('summary').filter({ hasText: 'Recheck child behavior' });
  await contribution.waitFor();
  assert.equal(await child.isVisible(), false);
  assert.equal(await integrated.getByRole('link', { name: 'Contribution receipt' }).isVisible(), false);
  await contribution.click();
  assert.equal(await integrated.getByRole('link', { name: 'Contribution receipt' }).isVisible(), true);
  assert.equal(await child.isVisible(), true);
  assert.equal(await integrated.getByRole('link', { name: logLabel }).isVisible(), false);
  await child.click();
  const text = await child.locator('..').innerText();
  for (const expected of [...identity, command.join(' '), 'Outstanding proof'])
    assert.ok(text.includes(expected), expected);
  return text;
}

async function inspectBossRevisions(dialog, tested, delivered) {
  const delivery = proofSection(dialog, 'Delivery revisions');
  for (const role of [/Batch candidate/, /Delivered revision/]) {
    await delivery.locator('summary').filter({ hasText: role }).click();
  }
  const deliveryText = await delivery.innerText();
  for (const expected of [tested.commit, tested.tree, delivered.commit, delivered.tree])
    assert.ok(deliveryText.includes(expected), expected);
  return deliveryText;
}

async function openClose(page, service, flow) {
  await service.flows.store.save(flow, flow.revision);
  await page.goto('/?issue=' + flow.issueId);
  await page.locator('[data-close-issue]').click();
  return page.getByRole('dialog', { name: 'Close this issue' });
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

function proofSection(dialog, name) {
  return dialog.getByRole('heading', { name, exact: true }).locator('..');
}

async function inspectRevisionProof(dialog, { head, tree, replay }) {
  const delivery = proofSection(dialog, 'Delivery revisions');
  const delivered = delivery.locator('summary').filter({ hasText: 'Delivered revision' });
  await delivered.waitFor();
  assert.match(await delivery.innerText(), /Later observed checkout.*No verification rerun/);
  assert.equal((await delivery.innerText()).includes(tree), false);
  await delivered.press('Enter');
  assert.ok((await delivered.locator('..').innerText()).includes(tree));

  if (replay) {
    const { candidate: source, log } = replay;
    const matchedDelivery = source.head === head && source.tree === tree;
    const revision = matchedDelivery ? delivered.locator('..') : await openEvidenceSource(delivery, delivered, source);
    const evidence = revision.getByText('Evidence by revision', { exact: true });
    const logLink = revision.getByRole('link', { name: log.label });
    assert.equal(await logLink.isVisible(), false);
    await evidence.click();
    assert.equal(await logLink.isVisible(), true);
    assert.match(await evidence.locator('..').innerText(), /Focused command/);
  }
  return delivery.innerText();
}

async function openEvidenceSource(delivery, delivered, source) {
  assert.equal((await delivered.locator('..').textContent()).includes('Focused command'), false);
  const summary = delivery.locator('summary').filter({ hasText: 'Evidence source revision' });
  await summary.click();
  const revision = summary.locator('..');
  const text = await revision.innerText();
  for (const identity of [source.head, source.tree]) assert.ok(text.includes(identity), identity);
  return revision;
}

async function inspectProof(page, dialog, { head, tree, file, expectedReplay }) {
  const work = proofSection(dialog, 'Retained Work proof');
  const workText = await work.innerText({ timeout: 5000 });
  for (const text of ['Passed', command.join(' '), attemptId, head, tree]) assert.ok(workText.includes(text), text);
  const replayText = await proofSection(dialog, 'Merge replay').innerText();
  assert.ok(replayText.includes(command.join(' ')));
  assert.match(replayText, expectedReplay);
  assert.equal((await dialog.innerText()).includes('Feature replay passed'), expectedReplay.test('Passed'));
  const hostedText = await proofSection(dialog, 'Outstanding hosted proof').innerText();
  assert.ok(hostedText.includes(hosted));
  assert.match(hostedText, /Missing/);
  const href = await work.getByRole('link', { name: file.label }).getAttribute('href');
  const response = await page.request.get(href);
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).content, workLog);
  return { workText, replayText, hostedText, href, workLog };
}
