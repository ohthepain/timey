import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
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

async function seedBatch(service, project) {
  await ensureProjectStores(service);
  const stores = registeredProjectStores(project);
  const { storeId, artifactStoreId } = resolveIssueStorage(project);
  const included = [batch, ...contributions];
  for (const { id, title, number } of included) {
    const metadata = stringify({ id, title, state: 'backlog', request_type: 'feature' });
    await stores.importIssue({
      id,
      number,
      report: '---\n' + metadata + '---\n\n' + title + '\n',
      location: 'open',
      storeId,
      artifactStoreId,
      operationId: 'fixture-' + id,
    });
  }
  await stores.refresh({ issueIds: included.map(({ id }) => id) });
  const flow = service.flows.read(service.flows.selected(batch.id));
  flow.bossBatch = 'included-issues-fixture';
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
  await boss.update((target) => {
    target.queue = [{ issue: 'paused-contribution', attempt: 'paused-merge', state: 'paused' }];
    target.batches = [
      {
        id: 'included-issues-fixture',
        issue: batch.id,
        branch: 'boss/batch/included-issues-fixture',
        issueReady: true,
        included: Object.fromEntries(contributions.map(({ id, pr }) => [id, { pr }])),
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
  writeFileSync(
    join(output, 'boss-batch-included-issues.json'),
    JSON.stringify({ candidate, batch, directUrl, rendered, contributionPRs, opened }, null, 2) + '\n'
  );
  await page.goto('about:blank', { waitUntil: 'commit' });
}
