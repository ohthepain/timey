import { captureTutorial } from './capture-tutorial.mjs';
import { submitClose, importBrowserIssue, installBrowserHumanInput } from './flow-browser-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { digest, git } from './factory-ui/common.mjs';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { bossDeliveryConfig } from './factory-ui/boss-checkpoint.mjs';
import { BossDelivery, deliverBatch } from './factory-ui/boss-delivery.mjs';
import { withoutBlock } from './factory-ui/flow-block-data.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { withBrowserScenarioFixture, withProjectIssuesMode } from './flow-browser-scenario-fixture.mjs';

export async function mergedIssueBrowserChecks({ page, project, service, screenshot, output, root, poll }) {
  return withBrowserScenarioFixture({ project, service }, async () => {
    installBrowserHumanInput(project, root);
    const { lifecycle } = readProjectSettings(project);
    if (!lifecycle.present) initializeProjectLifecycle(service, { digest: lifecycle.digest });
    const preferences = join(project, '.issues/preferences.json');
    if (!existsSync(preferences)) writeFileSync(preferences, '{"commit":true}');
    await withResolutionFixtures({ page, project, service, screenshot, output, poll });
  });
}

async function withResolutionFixtures({ page, project, service, screenshot, output, poll }) {
  const flows = service.flows;
  const observer = flows.observer;
  const fixture = { page, project, flows, screenshot, output, poll };
  try {
    await checkResolution(fixture);
  } finally {
    flows.observer = observer;
    await page.clock.setSystemTime(new Date());
  }
}

async function checkResolution({ page, project, flows, screenshot, output, poll }) {
  const id = '20261121-merged-readonly';
  const report = join(project, '.issues', id + '.md');
  const proof = join(project, '.issues', 'manual-merge-proof.txt');
  const proofText = 'Reviewed the rendered issue.\n';
  const revision = git(project, 'rev-parse', 'HEAD');
  await importResolutionIssue(project, id, 'Retain merged delivery', {
    human_checks: [
      {
        id: 'human-observation',
        kind: 'evidence',
        status: 'pending',
        blocks: 'closure',
        title: 'Review the acceptance result',
        instructions: 'Observe the delivered change.',
      },
    ],
    lifecycle_history: [
      {
        state: 'in-review',
        next: 'backlog',
        outcome: 'completed',
        revision,
        evidence: [{ path: proof, sha256: digest(proofText) }],
      },
    ],
  });
  const flow = flows.read(flows.selected(id));
  const workError = 'The comparison revision does not register the new Work browser scenario.';
  flow.blocks
    .find(({ kind }) => kind === 'work')
    .attempts.push(
      { id: 'blocked-work', status: 'blocked', summary: workError, startedAt: '2026-11-20T23:57:00Z' },
      { id: 'completed-work', status: 'completed', startedAt: '2026-11-20T23:59:00Z' }
    );
  const blocker = 'The issue checkout changed. Commit or preserve its changes before retrying Merge.';
  const pr = { number: 91, url: 'https://github.com/test/fixture/pull/91', head: 'verified-head', branch: 'dev' };
  flow.destination = { branch: pr.branch, pr: pr.number, url: pr.url };
  const originalObserver = flows.observer;
  const observations = new Map([[id, { pr }]]);
  flows.observer = {
    observe: async (flow, options) => observations.get(flow.issueId) ?? originalObserver.observe(flow, options),
  };
  flow.blocks
    .find((block) => block.kind === 'merge')
    .attempts.push({
      id: 'blocked-merge',
      status: 'blocked',
      startedAt: '2026-11-21T00:00:00Z',
      endedAt: '2026-11-21T00:01:00Z',
      summary: blocker,
    });
  await flows.store.save(flow, flow.revision);
  await page.clock.install();
  await page.goto('/?issue=' + id);
  await page.locator('#issue-playback[data-playback-mode="resume"]').waitFor();
  await page.locator('#most-recent-error').getByText(blocker, { exact: true }).waitFor();
  observations.set(id, { pr: { ...pr, mergedAt: new Date().toISOString(), revision: 'confirmed-merge' } });
  await page.clock.fastForward(60_000);
  await expectResolved(page);
  await checkRecoveredDelivery(page, pr.url, true);
  const saved = await poll(
    () => {
      const saved = flows.read(flows.selected(id));
      return saved.merged ? saved : null;
    },
    Boolean,
    'External merge receipt was not saved.'
  );
  const before = readFileSync(flows.store.path(id), 'utf8');
  const recentError = page.getByRole('region', { name: 'Most recent error' });
  assert.equal(await recentError.isVisible(), false);
  assert.equal(await page.locator('#issue-blocker').isVisible(), false);
  await page.locator('[data-block="work"]').click();
  await page.getByRole('tab', { name: 'Full output', exact: true }).click();
  const workHistory = page.locator('#inspector-body details.attempt-history');
  await workHistory.locator('summary').click();
  await workHistory.getByText(workError, { exact: true }).waitFor();
  assert.equal(await page.locator('#rename-issue').isDisabled(), true);
  assert.equal(await page.locator('#issue-playback').isVisible(), false);
  assert.equal(await page.locator('#rebuild-flow').isDisabled(), true);
  assert.equal(await page.locator('[data-open-palette]').isDisabled(), true);
  assert.equal(await page.locator('#close-with-reason').isVisible(), true);
  assert.equal(await page.locator('#close-with-reason').isEnabled(), true);
  await page.locator('[data-block="request"]').click();
  const fields = page.locator('#request-form textarea');
  await fields.first().waitFor();
  assert.equal(await page.locator('#request-form textarea:enabled').count(), 0);
  await page.locator('[data-block="merge"]').click();
  assert.equal(await page.locator('#run-block').isVisible(), false);
  assert.equal(await page.locator('[data-action="refresh-definition"]').isDisabled(), true);
  const otherId = '20261121-unmerged-editable';
  const otherReport = join(project, '.issues', otherId + '.md');
  const otherText = `---\nid: ${otherId}\ntitle: Unmerged issue\nstate: backlog\ncreated: 2026-11-21T00:00:00Z\n---\n\n## Original request\n\nStill editable.\n`;
  await importBrowserIssue(project, otherId, otherText);
  for (const [path, data] of [
    ['flow-action', { issueId: id, revision: saved.revision, action: 'continue', blockId: 'merge' }],
    ['issue-priority', { issueId: id, priorityId: 'minor' }],
    ['issue-folder-assign', { issueId: id, folderId: 'inbox' }],
    ['project-issues-bulk-edit', { issueIds: [otherId, id], changes: { runRetro: true } }],
  ]) {
    const response = await page.request.post('/api/' + path, {
      headers: { Origin: new URL(page.url()).origin, 'X-Factory-Action': 'manual' },
      data,
    });
    assert.equal(response.ok(), false, path);
    assert.match(JSON.stringify(await response.json()), /merged.*read.only/i, path);
  }
  assert.equal(readFileSync(otherReport, 'utf8'), otherText);
  await page.reload();
  await expectResolved(page);
  assert.equal(await recentError.isVisible(), false);
  await checkRecoveredDelivery(page, pr.url);
  assert.equal(readFileSync(flows.store.path(id), 'utf8'), before);
  assert.match(readFileSync(report, 'utf8'), /state: backlog/);
  await screenshot('merged-issue-readonly');
  const closureChecks = await requireExistingProof({ page, proof, proofText, id, flows });
  const deliveryChecks = await checkDeliveryBoundaries({
    page,
    project,
    flows,
    screenshot,
    observations,
    id,
    poll,
  });
  await page.goto('/?issue=' + id);
  await page.locator('#close-with-reason').click();
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  await dialog.locator('#closure-reason').selectOption('duplicate');
  await submitClose(dialog);
  await poll(() => flows.selected(id).closed, Boolean, 'Merged issue did not close.');
  await poll(() => !flows.closureBusy(id), Boolean, 'Merged issue cleanup did not finish.');
  assert.equal(await recentError.isVisible(), false);
  const closed = flows.selected(id);
  assert.equal(closed.closure.reason, 'duplicate');
  const after = flows.read(closed);
  assert.deepEqual(
    after.blocks.find((block) => block.kind === 'merge').attempts,
    saved.blocks.find((block) => block.kind === 'merge').attempts
  );
  await page.locator('#reopen-issue').waitFor();
  const reopen = await page.request.post('/api/issue-decision', {
    headers: { Origin: new URL(page.url()).origin, 'X-Factory-Action': 'manual' },
    data: { issueId: id, kind: 'reopen' },
  });
  assert.equal(reopen.ok(), false);
  assert.match(JSON.stringify(await reopen.json()), /merged.*read.only/i);
  writeFileSync(
    join(output, 'merged-issue-readonly.json'),
    JSON.stringify(
      {
        issueId: id,
        revision: saved.revision,
        manualMergeResolved: true,
        ...closureChecks,
        ...deliveryChecks,
        readOnly: true,
        closeAvailable: true,
        historyPreserved: true,
        httpMutationsRejected: true,
        bulkPreservedOtherIssue: true,
        closedWithReason: true,
        reopenBlocked: true,
      },
      null,
      2
    )
  );
}

function expectResolved(page) {
  return page
    .locator('#issue-execution-status')
    .filter({ hasText: /^Delivered\b/ })
    .waitFor();
}

function importResolutionIssue(project, id, title, metadata = {}) {
  const frontmatter = stringify({ id, title, state: 'backlog', created: '2026-11-21T00:00:00Z', ...metadata });
  return importBrowserIssue(project, id, '---\n' + frontmatter + '---\n\n## Original request\n\nVerify delivery.\n');
}

async function requireExistingProof({ page, proof, proofText, id, flows }) {
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  for (const error of [/evidence.*(?:missing|unavailable)/i, /required manual check.*actual observation/i]) {
    await page.locator('#close-with-reason').click();
    await dialog.locator('#closure-reason').selectOption('fixed');
    await dialog.getByRole('button', { name: 'Close issue', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('#error-message').filter({ hasText: error }).waitFor();
    assert.equal(flows.selected(id).closed, false);
    writeFileSync(proof, proofText);
    await page.reload();
  }
  return { fixedRequiresProof: true, fixedRequiresAcceptance: true };
}

async function checkDeliveryBoundaries({ page, project, flows, screenshot, observations, id, poll }) {
  const fixture = { project, flows, observations };
  const unmerged = await finishedWithOpenPR(fixture);
  const historical = await historicalMerge(fixture);
  const batch = await pendingBatch(fixture);
  await page.goto('/?issue=' + historical);
  await expectResolved(page);
  await page.goto('/?issue=' + unmerged);
  await page.locator('#issue-playback[data-playback-mode="close"]').waitFor();
  assert.match(await page.locator('#issue-execution-status').innerText(), /^Implemented\b/);
  await expectFixedBlocked(page, unmerged, screenshot);
  await page.goto('/?issue=' + batch.id);
  await page
    .locator('#issue-execution-status')
    .filter({ hasText: /^Implemented\b/ })
    .waitFor();
  await withProjectIssuesMode(page, async () => {
    await checkResolvedList(page, [id, historical], [unmerged, batch.id]);
    await batch.deliver();
    await page.goto('/?issue=' + batch.id);
    await expectResolved(page);
    await checkResolvedList(page, [id, historical, batch.id], [unmerged]);
    await screenshot('resolved-project-issues');
  });
  await closeDirectly({ page, flows, poll }, unmerged, 'wont-do');
  await closeDirectly({ page, flows, poll }, '20261121-unmerged-editable', 'duplicate');
  return {
    finishedWithUnmergedPR: true,
    historicalMergeResolved: true,
    intermediateBatchUnresolved: true,
    targetBatchResolved: true,
    resolvedFilter: [id, historical, batch.id],
    unresolvedFixedBlocked: true,
    directReasons: ['wont-do', 'duplicate'],
  };
}

async function finishedWithOpenPR({ project, flows, observations }) {
  const id = '20261121-finished-open-pr';
  await importResolutionIssue(project, id, 'Finished Flow with unmerged PR');
  const flow = flows.read(flows.selected(id));
  const pr = {
    number: 92,
    url: 'https://github.com/test/fixture/pull/92',
    head: 'ready-head',
    branch: 'dev',
    state: 'open',
  };
  flow.destination = { branch: pr.branch, pr: pr.number, url: pr.url };
  flow.blocks = withoutBlock(
    flow.blocks,
    flow.blocks.find(({ kind }) => kind === 'merge')
  );
  for (const block of flow.blocks.filter(({ kind }) => !['close', 'retro', 'cleanup'].includes(kind))) {
    block.attempts.push({
      id: 'finished-' + block.id,
      status: 'completed',
      startedAt: new Date().toISOString(),
      result: block.kind === 'publish' ? { verification: { head: pr.head } } : {},
    });
  }
  observations.set(id, { pr, head: pr.head });
  await flows.store.save(flow, flow.revision);
  return id;
}

async function historicalMerge({ project, flows, observations }) {
  const id = '20261121-historical-merge';
  await importResolutionIssue(project, id, 'Previously merged issue');
  const pr = {
    number: 93,
    url: 'https://github.com/test/fixture/pull/93',
    head: 'historical-head',
    branch: 'dev',
    revision: 'historical-merge',
    mergedAt: '2026-11-21T00:02:00Z',
  };
  const flow = flows.read(flows.selected(id));
  flow.destination = { branch: pr.branch, pr: pr.number, url: pr.url };
  await flows.store.save(flow, flow.revision);
  observations.set(id, { pr });
  return id;
}

async function pendingBatch({ project, flows, observations }) {
  const id = '20261121-boss-contribution';
  const { coordination } = await ensureProjectStores(flows.service);
  const { repository } = bossDeliveryConfig(project);
  const boss = new BossDelivery(coordination, repository, bossBatchTarget);
  const attempt = 'batch-merge';
  await boss.enable({ batching: true });
  assert.equal(await boss.admission(id, attempt), true);
  await boss.finish(attempt, { result: { pr: 94, revision: 'batch-merge' } });
  const batch = await boss.contribution(id);
  await importResolutionIssue(project, id, 'Issue delivered through Boss');
  const flow = flows.read(flows.selected(id));
  const mergedAt = new Date().toISOString();
  flow.destination = { branch: bossBatchTarget, pr: 94, url: 'https://github.com/test/fixture/pull/94' };
  flow.blocks
    .find(({ kind }) => kind === 'merge')
    .attempts.push({
      id: attempt,
      status: 'completed',
      startedAt: mergedAt,
      result: { pr: 94, revision: 'batch-merge', branch: batch.branch, mergedAt, batch: { issue: batch.issue } },
    });
  observations.set(id, {});
  await flows.store.save(flow, flow.revision);
  return {
    id,
    async deliver() {
      const finalAttempt = 'final-batch-merge';
      assert.equal(await boss.admission(batch.issue, finalAttempt, undefined, true), true);
      await deliverBatch(boss, batch.issue, {
        pr: 95,
        mergedAt: new Date().toISOString(),
        revision: 'final-batch-merge',
      });
      await boss.finish(finalAttempt);
    },
  };
}

async function checkResolvedList(page, included, excluded) {
  await page.getByRole('tab', { name: 'Issues', exact: true }).click();
  const frame = page.frameLocator('#project-issues iframe');
  const row = (id) => frame.locator('[data-issue-row="' + id + '"]');
  await frame.locator('[data-project-issue-mode="open"]').waitFor();
  await frame.getByRole('button', { name: 'Open', exact: true }).click();
  for (const id of included) await row(id).getByText('Resolved', { exact: true }).waitFor();
  await frame.getByRole('button', { name: 'Resolved', exact: true }).click();
  for (const id of included) await row(id).getByText('Resolved', { exact: true }).waitFor();
  for (const id of excluded) assert.equal(await row(id).count(), 0, id);
}

async function expectFixedBlocked(page, id, screenshot) {
  await page.locator('#issue-playback[data-playback-mode="close"]').click();
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  await dialog.getByText('Fixed becomes available after this issue is Resolved.').waitFor();
  await dialog.locator('option[value="fixed"]:disabled').waitFor({ state: 'attached' });
  assert.equal(await dialog.getByRole('button', { name: 'Close issue', exact: true }).isDisabled(), true);
  await screenshot('unresolved-fixed-closure');
  await dialog.locator('#cancel-issue-closure').click();
  const view = await (await page.request.get('/api/flow?issue=' + id)).json();
  const rejected = await page.request.post('/api/issue-decision', {
    headers: { Origin: new URL(page.url()).origin, 'X-Factory-Action': 'manual' },
    data: { ...view.closurePreview, kind: 'close', flowRevision: view.flow.revision, resolution: 'fixed' },
  });
  assert.equal(rejected.ok(), false);
  assert.match((await rejected.json()).error, /resolved/i);
}

async function closeDirectly({ page, flows, poll }, id, reason) {
  await page.goto('/?issue=' + id);
  const control = reason === 'wont-do' ? '#issue-playback[data-playback-mode="close"]' : '#close-with-reason';
  await page.locator(control).click();
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  await dialog.locator('#closure-reason').selectOption(reason);
  await submitClose(dialog);
  await poll(() => flows.selected(id).closed, Boolean, 'Direct closure did not finish.');
  assert.equal(flows.selected(id).closure.reason, reason);
  await poll(() => !flows.closureBusy(id), Boolean, 'Direct closure cleanup did not finish.');
}

async function checkRecoveredDelivery(page, url, record = false) {
  for (const [kind, description] of [
    ['publish', 'GitHub confirms PR #91 was published.'],
    ['merge', 'Merged externally. GitHub confirms PR #91 merged into dev.'],
  ]) {
    const card = page.locator('[data-node="' + kind + '"]');
    await card.locator('.block-status').getByText('completed', { exact: true }).waitFor();
    const act = async () => {
      await card.click();
      const details = page.locator('#inspector-body');
      await details.getByText(description, { exact: false }).waitFor();
      assert.equal(await details.getByRole('link', { name: /PR #91/ }).getAttribute('href'), url);
      assert.equal(await page.locator('#run-block').isVisible(), false);
    };
    if (record && kind === 'merge') {
      await card.scrollIntoViewIfNeeded();
      await captureTutorial('Factory', [
        {
          screen: page.locator('body'),
          control: card,
          instruction: 'Select Merge on a delivered issue to inspect the GitHub receipt.',
          expected: 'The inspector shows Merged externally and links to the pull request. Merge cannot run again.',
          act,
        },
      ]);
    } else await act();
  }
}
