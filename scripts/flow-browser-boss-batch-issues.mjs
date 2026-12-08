import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { prepareBatchWorkspace } from './factory-ui/boss-batch-flow.mjs';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { git } from './factory-ui/common.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { registeredProjectStores } from './factory-ui/stores/report-access.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';

const batch = { id: '20261203-included-boss-batch', title: 'Boss batch membership fixture', number: 9099 };
const contributions = Array.from({ length: 101 }, (_, index) => ({
  id: '20261203-included-boss-issue-' + index,
  title: 'Batch contribution ' + (index + 1),
  number: 9100 + index,
  pr: [123, 124, 124][index],
}));
const regularIssue = contributions.at(-1);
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
  const included = [batch, ...contributions];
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

async function checkKillBatch(page, service, boss, screenshot) {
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
  await screenshot('boss-batch-killed');
  await page.goto('/?issue=' + regularIssue.id);
  await page
    .getByText('Boss will carry this contribution into a new batch when the delivery queue next drains.')
    .waitFor();
  assert.equal(await page.getByRole('link', { name: /^Integrated · Boss batch/ }).count(), 0);
  const carried = await checkNextDrain(boss);
  assert.deepEqual(carried.included, previous.included);
  assert.equal((await boss.contribution(regularIssue.id)).issue, carried.issue);
  await checkSuccessorWorkspace(service.root, carried, previous.tip);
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

export async function bossBatchIssuesBrowserChecks({ page, service, project, output, candidate, screenshot }) {
  await seedBatch(service, project);
  await page.goto('/?issue=' + batch.id);
  const heading = page.getByRole('heading', { name: 'Included issues', exact: true });
  await heading.waitFor({ state: 'visible' });
  const directUrl = page.url();
  assert.equal(new URL(directUrl).searchParams.has('block'), false);

  const links = page.getByRole('region', { name: 'Included issues', exact: true }).getByRole('link');
  const rendered = await links.evaluateAll((elements) =>
    elements.map((link) => ({
      id: new URL(link.href).searchParams.get('issue'),
      label: link.innerText.trim(),
    }))
  );
  assert.deepEqual(
    rendered,
    contributions.map(({ id, number, title }) => ({ id, label: `#${number} ${title}` }))
  );
  const review = await page.request.get('/api/issue-closure?kind=boss-close&issue=' + encodeURIComponent(batch.id));
  assert.ok(review.ok(), await review.text());
  const preview = await review.json();
  assert.equal(preview.issueId, batch.id);
  assert.equal(preview.groupProof.kind, 'boss-batch');
  await screenshot('boss-batch-included-issues');
  const contributionPRs = await observeContributionPRs(page, screenshot);
  await checkBatchMergeSettings(page, service);

  await links.last().click();
  await page.waitForURL((url) => url.searchParams.get('issue') === regularIssue.id);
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
  await page.locator('[data-block="merge"]').click();
  await page.locator('#block-form').getByLabel('Name', { exact: true }).waitFor();
  await page.locator('#block-form').getByLabel('Parallel lane').waitFor();
  const boss = new BossDelivery(service.projectStores.coordination, 'test/fixture', bossBatchTarget);
  await boss.enable();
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
  await page.waitForURL((url) => url.searchParams.get('issue') === batch.id);
  await heading.waitFor({ state: 'visible' });
  const sidebarStatus = page.locator(
    `#issue-list [data-issue="${regularIssue.id}"] [data-execution-status="implemented"]`
  );
  const memberLink = links.and(page.locator(`[data-issue="${regularIssue.id}"]`));
  const includedStatus = memberLink.locator('[data-execution-status="implemented"]');
  await Promise.all([sidebarStatus.waitFor(), includedStatus.waitFor({ timeout: 5000 })]);
  assert.equal(await memberLink.getAttribute('aria-describedby'), `included-issue-status-${regularIssue.id}`);
  await checkKillBatch(page, service, boss, screenshot);
  writeFileSync(
    join(output, 'boss-batch-included-issues.json'),
    JSON.stringify({ candidate, batch, directUrl, rendered, contributionPRs, opened }, null, 2) + '\n'
  );
  await page.goto('about:blank', { waitUntil: 'commit' });
}
