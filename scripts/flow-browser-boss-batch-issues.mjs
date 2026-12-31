import { checkDeletionGate, verifyDeleted } from './flow-browser-deletion-gate.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { prepareBatchWorkspace, publishBatchIssue } from './factory-ui/boss-batch-flow.mjs';
import { batchFinalBranch, bossBatchTarget, killBatchMembership } from './factory-ui/boss-batches.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { git } from './factory-ui/common.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { registeredProjectStores } from './factory-ui/stores/report-access.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { revealInboxRow } from './flow-browser-fixture.mjs';
import { listBackgroundJobs } from './factory-ui/background-jobs.mjs';
import { confirmPermanentDelete, permanentDeleteAction } from './flow-browser-permanent-delete.mjs';

const batch = { id: '20261203-included-boss-batch', title: 'Boss batch membership fixture', number: 9099 };
const contributions = Array.from({ length: 101 }, (_, index) => ({
  id: '20261203-included-boss-issue-' + index,
  title: 'Batch contribution ' + (index + 1),
  number: 9100 + index,
  pr: [123, 124, 124][index],
}));
const regularIssue = contributions.at(-1);
const detachable = contributions.at(-2);
const unassigned = { id: '20261203-boss-batch-unassigned', title: 'Unassigned contribution', number: 9201 };
const savedMergeSettings = { label: 'Saved batch Merge name', lane: 1 };

async function fixtureNumbers(coordination, catalog) {
  const key = 'project/numbers';
  const previous = (await coordination.get(key)) ?? { revision: null, value: { next: 1 } };
  const next = Math.max(previous.value.next, ...catalog.map(({ value }) => value.number + 1));
  return { expected: { key, revision: previous.revision }, write: { key, value: { next } } };
}

async function seedBatch(service, project) {
  await ensureProjectStores(service);
  const stores = registeredProjectStores(project);
  const { storeId, artifactStoreId } = resolveIssueStorage(project);
  const included = [batch, ...contributions, unassigned];
  assert.equal(stores.records.id, storeId, 'The fixture needs one local store for reports and Coordination.');
  const reports = included.map(({ id, title }) => ({
    issueId: id,
    expectedRevision: null,
    report: '---\n' + stringify({ id, title, state: 'backlog', request_type: 'feature' }) + '---\n\n' + title + '\n',
    location: 'open',
  }));
  const catalog = included.map(({ id, number }) => ({
    key: 'catalog/' + id,
    value: { id, number, storeId, artifactStoreId, epoch: 'fixture-' + id, state: 'active' },
  }));
  // Three records per fixture issue and one number counter fit within the store's 99-key limit.
  const batchSize = 32;
  for (let offset = 0; offset < reports.length; offset += batchSize) {
    const rows = catalog.slice(offset, offset + batchSize);
    const numbers = await fixtureNumbers(stores.coordination, rows);
    await stores.issueStore(storeId).commitGroup({
      reports: reports.slice(offset, offset + batchSize),
      operationId: 'fixture-' + batch.id + '-' + offset,
      coordination: {
        expected: [...rows.map(({ key }) => ({ key, revision: null })), numbers.expected],
        writes: [...rows, numbers.write],
      },
    });
  }
  await stores.refresh({ issueIds: included.map(({ id }) => id) });
  const flow = service.flows.read(service.flows.selected(batch.id));
  flow.bossBatch = 'included-issues-fixture';
  flow.destination = { branch: bossBatchTarget };
  flow.bossContributions = [...contributions, { pr: 125 }];
  Object.assign(
    flow.blocks.find(({ kind }) => kind === 'merge'),
    savedMergeSettings
  );
  await service.flows.store.save(flow, flow.revision);
  const regularFlow = service.flows.read(service.flows.selected(regularIssue.id));
  regularFlow.destination = { branch: 'dev', pr: 126, url: 'https://github.com/test/fixture/pull/126' };
  regularFlow.bossContribution = {
    batchId: flow.bossBatch,
    branch: 'boss/batch/' + flow.bossBatch,
    base: git(project, 'rev-parse', 'HEAD'),
  };
  await service.flows.store.save(regularFlow, regularFlow.revision);
  for (const { id } of [detachable, unassigned]) {
    const assignedFlow = service.flows.read(service.flows.selected(id));
    assignedFlow.destination = { branch: bossBatchTarget };
    await service.flows.store.save(assignedFlow, assignedFlow.revision);
  }
}

async function observeContributionPRs(page, screenshot) {
  const expectations = [
    { number: 123, button: 'Issue #9100 PR #123', issues: ['#9100 Batch contribution 1'] },
    {
      number: 124,
      button: 'Issues #9101, #9102 PR #124',
      issues: ['#9101 Batch contribution 2', '#9102 Batch contribution 3'],
    },
    { number: 125, button: 'PR #125', issues: [] },
  ];
  const menus = page.locator('#issue-pr-menus details');
  assert.equal(await menus.count(), expectations.length);
  const observed = [];
  for (const { number, button, issues } of expectations) {
    const summary = page.getByText(button, { exact: true });
    const menu = menus.filter({ has: summary });
    await summary.click();
    const open = menu.getByRole('link', { name: 'Open', exact: true });
    const href = await open.getAttribute('href');
    assert.equal(href, `https://github.com/test/fixture/pull/${number}`);
    const associated = await menu
      .getByRole('list', { name: 'Associated issues' })
      .getByRole('listitem')
      .allInnerTexts();
    assert.deepEqual(associated, issues);
    const empty = menu.getByText('No associated issue', { exact: true });
    const emptyMessage = (await empty.isVisible()) ? await empty.innerText() : null;
    assert.equal(emptyMessage, issues.length ? null : 'No associated issue');
    observed.push({ button: await summary.innerText(), href, associated, emptyMessage });
    await screenshot('contribution-pr-' + number);
    await summary.click();
  }
  return observed;
}

async function checkBatchMergeSettings(page, service) {
  await page.locator('[data-block="merge"]').click();
  const form = page.locator('#block-form');
  await form.waitFor();
  assert.equal(await form.getByLabel('Name', { exact: true }).count(), 0);
  assert.equal(await form.getByLabel('Parallel lane').count(), 0);
  await form.locator('.system-prompt summary').click();
  const prompt = 'Keep the saved Merge route.';
  await form.getByLabel('Prompt text').fill(prompt);
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/flow-action')),
    form.locator('[type="submit"]').click(),
  ]);
  assert.ok(response.ok(), await response.text());
  const saved = service.flows.read(service.flows.selected(batch.id)).blocks.find(({ kind }) => kind === 'merge');
  assert.deepEqual({ label: saved.label, lane: saved.lane, prompt: saved.prompt }, { ...savedMergeSettings, prompt });
}

async function restoreBatchIssueType(page, service) {
  await page.locator('#graph [data-block="request"]').click();
  const form = page.locator('#request-form');
  await form.getByLabel('Issue type').selectOption({ label: 'Boss Batch' });
  const [response] = await Promise.all([
    page.waitForResponse(
      (reply) => reply.url().endsWith('/api/flow-action') && reply.request().postDataJSON().action === 'request'
    ),
    form.getByRole('button', { name: 'Save changes' }).click(),
  ]);
  assert.ok(response.ok(), await response.text());
  await page.locator('#issue-flow-name').filter({ hasText: 'Boss Batch' }).waitFor();
  const { flow } = await service.projectStores.readIssue(batch.id);
  assert.deepEqual(
    flow.blocks.map(({ kind }) => kind),
    ['request', 'merge', 'close']
  );
  await page.reload();
  await page.locator('#graph [data-block="request"]').click();
  assert.equal(await form.getByLabel('Issue type').inputValue(), 'boss-batch');
}

const membershipResponse = (page) =>
  page.waitForResponse((response) => response.url().endsWith('/api/boss-batch-membership'));

function removeFromBatch(page, { number, title }) {
  return page.getByRole('button', { name: `Remove #${number} ${title} from batch`, exact: true });
}

async function confirmBatchRemoval(page, button, expectedPrompt) {
  let prompt;
  page.once('dialog', (confirmation) => {
    prompt = confirmation.message();
    return confirmation.accept();
  });
  const [response] = await Promise.all([membershipResponse(page), button.click()]);
  assert.ok(response.ok(), await response.text());
  await button.waitFor({ state: 'detached' });
  if (expectedPrompt) assert.match(prompt, expectedPrompt);
}

async function checkRejectedDrops(page, boss) {
  for (const state of ['busy', 'closed']) {
    await boss.update((target) => {
      target.queue = target.queue.filter(({ issue }) => issue !== batch.id);
      if (state === 'busy')
        target.queue.push({ issue: batch.id, attempt: 'busy-final', state: 'paused', batchFinal: true });
      else target.batches[0].closed = true;
    });
    await page.reload();
    const source = await revealInboxRow(page, unassigned);
    const row = page.locator(`#issue-list [data-issue="${batch.id}"]`);
    await row.waitFor();
    assert.equal(await row.getAttribute('data-issue-boss-batch-drop'), null, state);
    await source.dragTo(row);
    assert.ok(!(await boss.batch(batch.id)).manualAssignments?.includes(unassigned.id), state);
  }
  await boss.update((target) => {
    delete target.batches[0].closed;
  });
}

async function checkBatchMembershipControls(page, service, boss, output) {
  const before = await service.projectStores.readIssue(unassigned.id);
  const source = page.locator(`#issue-list [data-issue="${unassigned.id}"][draggable="true"]`);
  const destination = page.locator(`#issue-list [data-issue-boss-batch-drop="${batch.id}"]`);
  await Promise.all([source.waitFor(), destination.waitFor()]);
  await source.scrollIntoViewIfNeeded();
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control: source,
        instruction: 'Drag Unassigned contribution onto Boss batch membership fixture in the sidebar.',
        expected: 'The issue appears in the batch’s assigned issues.',
        async act() {
          const [added] = await Promise.all([membershipResponse(page), source.dragTo(destination)]);
          assert.ok(added.ok(), await added.text());
          await page
            .locator('#assigned-batch-issues-list')
            .getByRole('link', { name: /Unassigned contribution/ })
            .waitFor();
        },
      },
    ],
    undefined,
    process.env.TIMEY_FOCUSED_TEST_OUTPUT || output
  );
  const membership = await boss.batch(batch.id);
  assert.ok(membership.manualAssignments.includes(unassigned.id));
  assert.equal(membership.included[unassigned.id], undefined);

  const remove = removeFromBatch(page, unassigned);
  const prompt = page.waitForEvent('dialog');
  const click = remove.click();
  const dialog = await prompt;
  assert.match(dialog.message(), /issue and its progress will be kept/i);
  await dialog.dismiss();
  await click;
  assert.ok((await boss.batch(batch.id)).manualAssignments.includes(unassigned.id));

  await confirmBatchRemoval(page, remove);
  assert.ok(!(await boss.batch(batch.id)).manualAssignments?.includes(unassigned.id));
  const after = await service.projectStores.readIssue(unassigned.id);
  assert.deepEqual({ report: after.report, flow: after.flow }, { report: before.report, flow: before.flow });
}

async function checkIntegratedRemoval(page, boss) {
  const saved = (await boss.batch(batch.id)).included[detachable.id];
  const remove = removeFromBatch(page, detachable);
  await confirmBatchRemoval(page, remove);
  assert.equal((await boss.contribution(detachable.id)).status, 'Removed from batch');

  const source = page.locator(`#issue-list [data-issue="${detachable.id}"][draggable="true"]`);
  const destination = page.locator(`#included-issues[data-issue-boss-batch-drop="${batch.id}"] #included-issues-title`);
  const [added] = await Promise.all([membershipResponse(page), source.dragTo(destination)]);
  assert.ok(added.ok(), await added.text());
  await remove.waitFor();
  assert.deepEqual((await boss.batch(batch.id)).included[detachable.id], saved);
  assert.equal((await boss.contribution(detachable.id)).status, 'Integrated');
}

async function checkKillBatch(page, service, boss, screenshot, poll) {
  const stores = service.projectStores;
  const attempt = 'interrupted-final-merge';
  const { flow } = await stores.readIssue(batch.id);
  await stores.beginAttempt({
    issueId: batch.id,
    blockId: 'merge',
    attempt: { id: attempt, status: 'running', startedAt: new Date().toISOString() },
    expectedRevision: flow.revision,
    operationId: 'admit-interrupted-batch',
  });
  await stores.refresh({ issueIds: [batch.id] });
  const previous = await boss.batch(batch.id);
  await page.reload();
  const kill = page.getByRole('button', { name: 'Kill batch…', exact: true });
  await kill.waitFor();
  page.once('dialog', (dialog) => dialog.dismiss());
  await kill.click();
  assert.equal((await boss.batch(batch.id)).killed, undefined);

  page.once('dialog', (dialog) => dialog.accept());
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/boss-batch-kill')),
    kill.click(),
  ]);
  assert.ok(response.ok(), await response.text());
  const { successorIssueId } = await response.json();
  assert.equal(successorIssueId, null, 'Kill must not immediately create a successor batch.');
  await page.getByText('Its contributions are waiting for the next queue drain.').waitFor();
  await page.locator(`#factory-queue-strip [data-queue-issue="${batch.id}"]`).waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('link', { name: 'Open the successor batch', exact: true }).count(), 0);
  assert.equal(await kill.isVisible(), false);
  assert.equal(await page.getByRole('button', { name: '■ Stop', exact: true }).isVisible(), false);
  assert.equal(await stores.coordination.get('claims/' + batch.id), null);
  const stoppedFlow = (await stores.readIssue(batch.id)).flow;
  assert.equal(stoppedFlow.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1).status, 'stopped');
  assert.deepEqual((await boss.batch(batch.id)).included, previous.included);
  assert.equal((await boss.contribution(regularIssue.id)).issue, undefined);
  assert.ok(await stores.readIssue(regularIssue.id));
  await checkRepeatedKill(page, response, successorIssueId);
  await boss.checkpoint();
  assert.equal((await boss.batch(batch.id)).killed.successorIssueId, null);
  const excluded = detachable;
  await confirmBatchRemoval(page, removeFromBatch(page, excluded));
  await page
    .locator('#included-issues-list')
    .getByRole('link', { name: `#${regularIssue.number} ${regularIssue.title}`, exact: true })
    .waitFor();
  await page
    .locator('#previously-included-issues-list')
    .getByRole('link', { name: `#${excluded.number} ${excluded.title}`, exact: true })
    .waitFor();
  assert.deepEqual((await boss.batch(batch.id)).included[excluded.id], previous.included[excluded.id]);
  assert.ok(await stores.readIssue(excluded.id));
  assert.equal((await boss.contribution(excluded.id)).status, 'Removed from batch');
  await screenshot('boss-batch-killed');
  await page.goto('/?issue=' + regularIssue.id);
  await page
    .getByText('Boss will carry this contribution into a new batch when the delivery queue next drains.')
    .waitFor();
  assert.equal(await page.getByRole('link', { name: /^Integrated · Boss batch/ }).count(), 0);
  const carried = await checkNextDrain(boss);
  const expected = { ...previous.included };
  delete expected[excluded.id];
  assert.deepEqual(carried.included, expected);
  assert.equal((await boss.contribution(regularIssue.id)).issue, carried.issue);
  await checkSuccessorWorkspace(service.root, carried, previous.tip);
  await checkHistoricalCarryoverRemoval(page, service, boss, carried);
  await checkKilledBatchDeletion(page, service, boss, poll);
}

async function checkKilledBatchDeletion(page, service, boss, poll) {
  const { root, flows, projectStores: stores } = service;
  const { id, branch, tip, included } = await boss.batch(batch.id);
  const checkout = join(root, '.issues/issue-work', batch.id);
  git(root, 'worktree', 'add', '-b', branch, checkout, tip);
  const finalBranch = batchFinalBranch(id);
  const finalCheckout = checkout + '-final';
  git(root, 'worktree', 'add', '-b', finalBranch, finalCheckout, tip);
  const draft = join(checkout, 'uncommitted-batch-repair.txt');
  writeFileSync(draft, 'Unfinished repair.\n');
  const issue = flows.selected(batch.id);
  const flow = flows.read(issue);
  flow.workspace = { branch, base: tip, checkout };
  await flows.store.save(flow, flow.revision);
  const before = await stores.readIssue(regularIssue.id);

  await page.reload();
  const cleanup = page.getByRole('button', { name: 'Cleanup and Delete', exact: true });
  await cleanup.click();
  const dialog = page.getByRole('dialog', { name: 'Permanently delete issue' });
  await dialog.locator('#folder-delete-blocked summary').click();
  await dialog.getByText(/uncommitted-batch-repair.txt/).waitFor();
  assert.equal(await dialog.locator('#folder-delete-confirm').isVisible(), false);
  await dialog.locator('#folder-delete-dismiss').click();
  assert.ok(await stores.readIssue(batch.id));
  assert.equal(readFileSync(draft, 'utf8'), 'Unfinished repair.\n');
  assert.equal(git(root, 'rev-parse', finalBranch), tip);

  unlinkSync(draft);
  git(root, 'worktree', 'lock', finalCheckout);
  await cleanup.click();
  await dialog.locator('#folder-delete-blocked summary').click();
  await dialog.getByText(/shared, locked, or checked out at a different path/).waitFor();
  await dialog.locator('#folder-delete-dismiss').click();
  assert.ok(await stores.readIssue(batch.id));
  assert.equal(existsSync(finalCheckout), true);
  git(root, 'worktree', 'unlock', finalCheckout);

  await checkDeletionGate(page, stores, batch);
  assert.ok((await stores.readIssue(batch.id)).flow.discarded);
  assert.equal(existsSync(checkout), false);
  await cleanup.click();
  const { actionId, accepted, blocked } = await confirmPermanentDelete(page, dialog);
  assert.deepEqual(accepted, [batch.id], JSON.stringify(blocked));
  const result = await poll(
    async () => (await listBackgroundJobs(service)).find((item) => item.id === actionId && item.status === 'completed'),
    Boolean,
    'Batch rewind and deletion did not finish for ' + actionId,
    60_000
  );
  assert.equal(result.completed, 1, JSON.stringify(result.results));
  const action = await permanentDeleteAction(page, batch.title, 'completed', actionId);
  await action.card.getByText('Deleted 1 issue.', { exact: true }).waitFor();
  await action.close();
  assert.equal((await stores.coordination.get('catalog/' + batch.id)).value.state, 'deleted');
  assert.equal(existsSync(join(root, '.issues', batch.id + '.md')), false);
  await verifyDeleted(page, stores, batch, poll);
  await checkDeletionGate(page, stores, unassigned);
  await page.locator('#delete-issue').click();
  await confirmPermanentDelete(page, dialog);
  await verifyDeleted(page, stores, unassigned, poll);
  const after = await stores.readIssue(regularIssue.id);
  assert.deepEqual({ report: after.report, flow: after.flow }, { report: before.report, flow: before.flow });
  assert.deepEqual((await boss.batch(batch.id)).included, included);
  assert.equal(git(root, 'rev-parse', branch), tip);
  assert.equal(existsSync(checkout), false);
  assert.equal(existsSync(finalCheckout), false);
  assert.equal(git(root, 'branch', '--list', finalBranch), '');
}

async function checkHistoricalCarryoverRemoval(page, service, boss, carried) {
  await boss.update((target) => {
    const successor = target.batches.find(({ id }) => id === carried.id);
    killBatchMembership(target, successor, boss.store.now());
  });
  await publishBatchIssue(
    service.flows,
    { target: bossBatchTarget, remote: 'origin' },
    await boss.batch(carried.issue)
  );
  const { number, flow } = await service.projectStores.readIssue(carried.issue);
  assert.equal(flow.routeType, 'boss-batch');
  assert.deepEqual(
    flow.blocks.map(({ kind }) => kind),
    ['request', 'merge', 'close']
  );
  await page.goto('/?issue=' + batch.id);
  await page.getByRole('heading', { name: 'Previously included issues', exact: true }).waitFor();
  assert.equal(await page.locator(`#factory-queue-strip [data-queue-issue="${carried.issue}"]`).count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'Included issues', exact: true }).isVisible(), false);
  const remove = removeFromBatch(page, regularIssue);
  await confirmBatchRemoval(page, remove, new RegExp('pending carryover in #' + number + '\\b'));
  assert.ok((await boss.batch(batch.id)).included[regularIssue.id]);
  assert.ok((await boss.batch(carried.issue)).included[regularIssue.id]);
  assert.ok(!(await boss.batch(carried.issue)).killed.carriedIssueIds.includes(regularIssue.id));
  assert.equal((await boss.contribution(regularIssue.id)).status, 'Removed from batch');
}

async function checkNextDrain(boss) {
  const attempt = 'later-delivery-work';
  await boss.admission('later-delivery-issue', attempt);
  await boss.checkpoint();
  assert.equal((await boss.batch(batch.id)).killed.successorIssueId, null);
  await boss.finish(attempt);
  await boss.update((target) => {
    delete target.hold;
  });
  await boss.checkpoint();
  const { successorIssueId } = (await boss.batch(batch.id)).killed;
  assert.ok(successorIssueId, 'The next queue drain should create the successor.');
  await boss.update((target) => {
    target.hold = { reason: 'The browser fixture must not start a batch delivery.' };
  });
  return boss.batch(successorIssueId);
}

async function checkRepeatedKill(page, firstResponse, successorIssueId) {
  const replay = await page.request.post(firstResponse.url(), {
    data: firstResponse.request().postDataJSON(),
    headers: { origin: new URL(firstResponse.url()).origin, 'x-factory-action': 'manual' },
  });
  assert.ok(replay.ok(), await replay.text());
  assert.equal((await replay.json()).successorIssueId, successorIssueId);
}

async function checkSuccessorWorkspace(root, successor, expectedTip) {
  const remote = 'carryover-proof';
  const repository = 'test/fixture';
  git(root, 'remote', 'add', remote, `https://github.com/${repository}.git`);
  const service = {
    root,
    guard(checkout, scope, phase) {
      assert.equal(checkout, root);
      assert.deepEqual(scope.issues, [successor.issue]);
      assert.equal(phase, 'implement');
    },
  };
  const workspace = await prepareBatchWorkspace(service, {}, { remote, repository }, successor);
  assert.equal(git(workspace.checkout, 'rev-parse', 'HEAD'), expectedTip);
  assert.equal(git(workspace.checkout, 'branch', '--show-current'), successor.branch);
}

export async function bossBatchIssuesBrowserChecks({ page, service, project, output, candidate, screenshot, poll }) {
  await seedBatch(service, project);
  await page.goto('/?issue=' + batch.id);
  const heading = page.getByRole('heading', { name: 'Included issues', exact: true });
  await heading.waitFor({ state: 'visible' });
  const directUrl = page.url();
  assert.equal(new URL(directUrl).searchParams.has('block'), false);

  const links = page.getByRole('region', { name: 'Included issues', exact: true }).getByRole('link');
  const rendered = await links.evaluateAll((elements) =>
    elements.map((link) => ({
      reference: new URL(link.href).searchParams.get('issue'),
      label: link.innerText.trim(),
    }))
  );
  assert.deepEqual(
    rendered,
    contributions.map(({ number, title }) => ({ reference: String(number), label: `#${number} ${title}` }))
  );
  const review = await page.request.get('/api/issue-closure?kind=boss-close&issue=' + encodeURIComponent(batch.id));
  assert.ok(review.ok(), await review.text());
  const preview = await review.json();
  assert.equal(preview.issueId, batch.id);
  assert.equal(preview.groupProof.kind, 'boss-batch');
  await screenshot('boss-batch-included-issues');
  const contributionPRs = await observeContributionPRs(page, screenshot);
  await checkBatchMergeSettings(page, service);
  await restoreBatchIssueType(page, service);

  await links.last().click();
  await page.waitForURL((url) => url.searchParams.get('issue') === String(regularIssue.number));
  await page.locator('#issue-title').filter({ hasText: regularIssue.title }).waitFor();
  await heading.waitFor({ state: 'hidden' });
  const deliveryPR = page.locator('#issue-pr-label');
  await deliveryPR.waitFor();
  const opened = {
    url: page.url(),
    title: await page.title(),
    pullRequests: await page.locator('#issue-pr-menus summary').allTextContents(),
  };
  assert.equal(opened.title, `#${regularIssue.number} - ${regularIssue.title}`);
  assert.deepEqual(opened.pullRequests, ['PR#126']);
  await screenshot('boss-batch-included-issue-opened');
  await page.locator('#graph [data-block="request"]').click();
  const request = page.locator('#request-form');
  await request.waitFor();
  assert.equal(await request.locator('option[value="boss-batch"]').count(), 0);
  await page.locator('[data-block="merge"]').click();
  await page.locator('#block-form').getByLabel('Name', { exact: true }).waitFor();
  await page.locator('#block-form').getByLabel('Parallel lane').waitFor();
  const boss = new BossDelivery(service.projectStores.coordination, 'test/fixture', bossBatchTarget);
  await boss.enable({ batching: true });
  const tip = git(project, 'rev-parse', 'HEAD');
  await boss.update((target) => {
    target.hold = { reason: 'The browser fixture must not start a batch delivery.' };
    target.queue = [{ issue: 'paused-contribution', attempt: 'paused-merge', state: 'paused' }];
    target.batches = [
      {
        id: 'included-issues-fixture',
        issue: batch.id,
        branch: 'boss/batch/included-issues-fixture',
        issueReady: true,
        openedAt: new Date().toISOString(),
        tip,
        included: Object.fromEntries(contributions.map(({ id, pr }) => [id, { pr, revision: tip }])),
        rolledOver: [],
        repairs: [],
      },
    ];
  });
  await page.reload();
  const batchLink = page.getByRole('link', { name: `Integrated · Boss batch #${batch.number}`, exact: true });
  await batchLink.click();
  await page.waitForURL((url) => url.searchParams.get('issue') === String(batch.number));
  await heading.waitFor({ state: 'visible' });
  const sidebarRow = await revealInboxRow(page, regularIssue);
  const sidebarStatus = sidebarRow.locator('[data-execution-status="implemented"]');
  const memberLink = links.and(page.locator(`[data-issue="${regularIssue.id}"]`));
  const includedStatus = memberLink.locator('[data-execution-status="implemented"]');
  await Promise.all([sidebarStatus.waitFor(), includedStatus.waitFor({ timeout: 5000 })]);
  assert.equal(await memberLink.getAttribute('aria-describedby'), `included-issue-status-${regularIssue.id}`);
  await checkBatchMembershipControls(page, service, boss, output);
  await checkIntegratedRemoval(page, boss);
  await checkRejectedDrops(page, boss);
  await checkKillBatch(page, service, boss, screenshot, poll);
  writeFileSync(
    join(output, 'boss-batch-included-issues.json'),
    JSON.stringify({ candidate, batch, directUrl, rendered, contributionPRs, opened }, null, 2) + '\n'
  );
  await page.goto('about:blank', { waitUntil: 'commit' });
}
