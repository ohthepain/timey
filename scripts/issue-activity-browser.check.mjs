import { remoteIssueTools } from './factory-ui/remote-issue-tools.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { git } from './factory-ui/common.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

const repository = 'example/demo';
const command = ['node', '--test', 'scripts/issue-activity-browser.check.mjs'];
const output = process.env.TIMEY_FOCUSED_TEST_OUTPUT || '.issues/evidence/issue-activity';
const tile = (page, id) => page.locator('[data-queue-issue="' + id + '"]');

async function runner(t, shared) {
  const app = await flowChromeFixture(t);
  const { service } = app;
  const { root } = service;
  writeProjectGitSettings(root, { provider: 'github', repository, remote: 'origin' });
  git(root, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
  const { revision: _, ...config } = readStoreConfig(root);
  const directory = join(root, '.issues/stores');
  mkdirSync(join(root, '.issues'), { recursive: true });
  cpSync('.issues/triage-labels.md', join(root, '.issues/triage-labels.md'));
  if (shared) {
    config.projectId = shared.projectId;
    config.stores[0].directory = shared.directory;
    writeFileSync(join(root, '.issues/stores.json'), JSON.stringify(config));
    await closeProjectStores(service);
  }
  const stores = await ensureProjectStores(service, { fresh: true });
  const boss = new BossDelivery(stores.coordination, repository, 'dev');
  return { ...app, stores, boss, shared: { directory, projectId: config.projectId }, flows: service.flows };
}

async function admit({ service, flows, stores, boss }, name) {
  const id = '20261227-activity-' + name;
  await writeBrowserIssue(service, { id, title: name, body: 'Publish this example.' });
  const flow = flows.read(flows.selected(id));
  const blockId = flow.blocks.find((block) => block.kind === 'merge').id;
  flow.destination = { branch: 'dev' };
  const saved = await flows.store.save(flow, flow.revision);
  const queue = flows.runCapacity.queue();
  const session = flows.runCapacity.session;
  const ticket = await queue.grant(
    await queue.request({ issueId: id, createdBy: session, kind: 'factory', blockId }),
    session
  );
  const attempt = {
    id: 'merge-' + name,
    startedAt: new Date().toISOString(),
    status: 'running',
    details: [],
    output: '',
  };
  const result = await stores.beginAttempt({
    issueId: id,
    blockId,
    attempt,
    expectedRevision: saved.revision,
    operationId: 'start-' + name,
    runSlot: ticket,
  });
  const { owner } = result;
  await stores.refresh();
  flows.active.set(id, { storeOwner: owner, attemptId: attempt.id, blockId, controller: new AbortController() });
  const request = { issueId: id, title: name, attempt: attempt.id, blockId, claim: inputDigest(owner.token) };
  assert.ok(await boss.requestDelivery(request));
  return { id, owner, request, ticket, queue, flow: result.flow, flows };
}

async function checkpoint(row, code, extra = {}) {
  const attempt = row.flow.blocks.find((b) => b.id === row.request.blockId).attempts.at(-1);
  attempt.phase = {
    code,
    owner: row.owner.runnerId,
    acquiredAt: row.owner.acquiredAt,
    attemptId: attempt.id,
    startedAt: new Date(Date.now() - 65000).toISOString(),
    pr: 42,
    ...extra,
  };
  const start = performance.now();
  row.flow = await row.flows.store.save(row.flow, row.flow.revision);
  return { code, start, published: performance.now() };
}

async function open(app, query) {
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(12000);
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?' + query);
  return page;
}

async function conflict(app, row) {
  await row.queue.transition(row.ticket, 'waiting', 'Waiting for CI: Browser checks');
  const page = await open(app, 'issue=' + row.id);
  await tile(page, row.id).waitFor();
  await page.locator('#playback-status').filter({ hasText: 'Waiting for CI' }).waitFor();
  const labels = {
    queue: await tile(page, row.id).locator('[data-queue-status]').innerText(),
    sidebar: await page
      .locator('#open-issues [data-execution-status="merging"] + [role=tooltip]')
      .first()
      .textContent(),
    header: await page.locator('#issue-execution-status').innerText(),
    subtitle: await page.locator('#issue-subtitle-summary').innerText(),
    footer: await page.locator('#flow-footer-label').textContent(),
    playback: await page.locator('#playback-status').innerText(),
  };
  assert.equal(labels.queue, 'Slot held');
  assert.match(labels.sidebar, /Merging/);
  writeFileSync(join(output, 'before.json'), JSON.stringify(labels));
}

async function agreement(page, row, code, label) {
  const marker = '[data-activity="' + code + '"]';
  await page
    .locator('#issue-execution-status ' + marker)
    .waitFor()
    .catch(async (error) => {
      console.error((await page.locator('body').innerText()).slice(0, 1300));
      throw error;
    });
  const selected = await row.flows.view(row.id);
  assert.equal(selected.issue.activity.label, label);
  const tools = remoteIssueTools(row.flows.service, { flows: () => row.flows });
  const status = await tools.issue_status.run({ issueId: row.id });
  assert.equal(status.issue.activity.label, label);
  const listed = await tools.issues_list.run({ location: 'open', issueId: row.id });
  assert.equal(listed.issues[0].activity.label, label);
  assert.deepEqual(selected.issues.find((r) => r.id === row.id).activity, selected.issue.activity);
  const scopes = [page.locator('#issue-execution-status'), page.locator('#playback-status')];
  if (code !== 'delivered') scopes.push(tile(page, row.id), page.locator('#flow-footer-label'));
  for (const scope of scopes) {
    const live = scope.locator(marker);
    await live.waitFor({ state: 'attached' });
    assert.ok((await live.textContent()).includes(label), await live.textContent());
  }
  await page
    .locator('#open-issues [role=tooltip]' + marker)
    .filter({ hasText: label })
    .first()
    .waitFor({ state: 'attached' });
  return selected.issue.activity;
}

async function details(page, row) {
  const screen = page.locator('#factory-queue-row');
  const control = screen.getByRole('button', { name: 'Compact queue' });
  const item = tile(page, row.id);
  const tooltip = page.locator('#factory-queue-tooltip');
  const recording = await captureTutorial('Factory', [
    {
      screen,
      control,
      instruction: 'Select Compact queue to check the current operation beside the issue number.',
      expected: 'The tile still shows Waiting for CI. Point to it to see the pending check and held slot.',
      async act() {
        await control.click();
        await screen.getByRole('button', { name: 'Expand queue' }).waitFor();
        assert.equal(await item.locator('[data-queue-status]').innerText(), 'Waiting for CI');
        await item.hover();
        await tooltip.waitFor();
        assert.match(await tooltip.innerText(), /Browser checks/);
      },
    },
  ]);
  await page.mouse.move(0, 0);
  await item.focus();
  await tooltip.waitFor();
  assert.match(await tooltip.innerText(), /slot/i);
  assert.match(await tooltip.innerText(), /Browser checks/);
  assert.ok(await item.getAttribute('aria-describedby'));
  const elapsed = page.locator('#issue-execution-status [data-activity-elapsed]');
  const first = await elapsed.innerText();
  assert.match(first, /^\d+:\d+$/);
  await page.waitForFunction(
    (old) => document.querySelector('#issue-execution-status [data-activity-elapsed]')?.innerText !== old,
    first
  );
  await screen.getByRole('button', { name: 'Expand queue' }).click();
  return { ...recording, command };
}

async function contention(app, page, first, row) {
  assert.equal(await app.boss.requestSlot(first.request), true);
  await checkpoint(first, 'merging');
  app.service.flowChanges.notify('inbox');
  await tile(page, first.id).getByText('Merging', { exact: true }).waitFor();
  await agreement(page, row, 'ci', 'Waiting for CI');
  assert.equal(await app.boss.requestSlot(row.request), false);
  await checkpoint(row, 'merge-capacity');
  app.service.flowChanges.notify('inbox');
  const blocker = page.locator('#playback-status [data-activity-blocker]');
  await blocker.waitFor();
  const reference = await page.evaluate((id) => window.issueLinks.reference(id), first.id);
  assert.equal(await blocker.getAttribute('href'), '/?issue=' + reference);
  assert.match(await blocker.innerText(), /^Waiting for #\d+/);
  await agreement(page, row, 'merge-capacity', await blocker.innerText());
  assert.equal((await app.stores.coordination.get(app.boss.key)).value.holder, first.request.attempt);
  app.flows.autoplay.set(row.id, { mode: 'paused', userPaused: true });
  app.service.flowChanges.notify('flow', row.id);
  await agreement(page, row, 'pausing', 'Pausing');
  assert.equal((await app.stores.coordination.get('claims/' + row.id)).value.attemptId, row.request.attempt);
  app.flows.autoplay.delete(row.id);
  await app.boss.finish(first.request.attempt);
  await app.boss.releaseDelivery(first.request.attempt);
  assert.equal(await app.boss.requestSlot(row.request), true);
}

async function complete(app, page, row) {
  const { owner, id, queue, ticket } = row;
  const result = { pr: 42, revision: 'confirmed-merge', branch: 'dev', mergedAt: new Date().toISOString() };
  await app.boss.finish(owner.attemptId, { result });
  await app.boss.releaseDelivery(owner.attemptId);
  await queue.transition(ticket);
  await app.stores.finishAttempt(owner, { operationId: 'finish-' + id, result: { status: 'completed', result } });
  app.flows.active.delete(id);
  await app.stores.refresh();
  app.service.flowChanges.notify('flow', id);
  assert.equal(await app.stores.coordination.get('claims/' + id), null);
  await agreement(page, row, 'delivered', 'Delivered');
}

async function reconnect(observer, remote) {
  const capacity = observer.flows.runCapacity;
  const queue = capacity.queue();
  const outage = mock.method(capacity, 'queue', () => ({
    ...queue,
    async read() {
      throw Error('Shared Run queue unavailable');
    },
  }));
  observer.service.flowChanges.notify('inbox');
  await remote.locator('#issue-execution-status [data-activity="unavailable"]').waitFor();
  outage.mock.restore();
  observer.service.flowChanges.notify('inbox');
  await remote.locator('#issue-execution-status [data-activity="verification"]').waitFor();
  const connection = remote.locator('#connection-status');
  await remote.context().setOffline(true);
  observer.service.flowChanges.notify('inbox');
  await connection.filter({ hasText: /Offline|unconfirmed/i }).waitFor();
  await remote.context().setOffline(false);
  observer.service.flowChanges.notify('inbox');
  await connection.filter({ hasText: /Live/ }).waitFor({ timeout: 25000 });
}

async function interruptOwner(app, page, row) {
  const active = app.flows.active.get(row.id);
  app.flows.active.delete(row.id);
  app.service.flowChanges.notify('inbox');
  await page.locator('#issue-execution-status [data-activity="interrupted"]').waitFor();
  assert.equal((await app.stores.coordination.get('claims/' + row.id)).value.attemptId, row.owner.attemptId);
  app.flows.active.set(row.id, active);
  app.service.flowChanges.notify('inbox');
  await page.locator('#issue-execution-status [data-activity="verification"]').waitFor();
}

async function propagation(t, app, page, row) {
  const observer = await runner(t, app.shared);
  assert.notEqual(observer.stores.runnerId, app.stores.runnerId);
  const shared = await observer.stores.coordination.get('claims/' + row.id);
  assert.equal(shared?.value.attemptId, row.owner.attemptId);
  const initial = await observer.flows.view(row.id);
  assert.equal(initial.issue.activity?.code, 'publication', JSON.stringify(initial.issue.activity));
  const remote = await open(observer, 'issue=' + row.id);
  await remote
    .locator('#issue-execution-status [data-activity="publication"]')
    .waitFor()
    .catch(async (error) => {
      t.diagnostic((await remote.locator('body').innerText()).slice(0, 1500));
      throw error;
    });
  const responses = [];
  remote.on('response', async (response) => {
    if (new URL(response.url()).pathname !== '/api/flow') return;
    const at = performance.now();
    const body = await response.json().catch(() => null);
    if (body?.issue?.activity?.code === 'verification') responses.push(at);
  });
  const sample = await checkpoint(row, 'verification');
  await Promise.all(
    [page, remote].map(async (current) => {
      await current.locator('#issue-execution-status [data-activity="verification"]').waitFor({ timeout: 75000 });
      sample[current === page ? 'owner' : 'observer'] = performance.now() - sample.start;
    })
  );
  await agreement(page, row, 'verification', 'Verifying');
  assert.equal(await page.locator('#playback-status [data-activity-blocker]').count(), 0);
  sample.observed = responses[0];
  await reconnect(observer, remote);
  await interruptOwner(app, page, row);
  return sample;
}

test('Shared issue activity follows a delivery through CI and exclusive admission', async (t) => {
  mkdirSync(output, { recursive: true });
  const app = await runner(t);
  const first = await admit(app, 'other');
  const row = await admit(app, 'example');
  await checkpoint(first, 'verification');
  if (process.env.ACTIVITY_BASELINE) return conflict(app, row);
  await checkpoint(row, 'publication');
  const page = await open(app, 'issue=' + row.id);
  await agreement(page, row, 'publication', 'Publishing');
  await tile(page, first.id).getByText('Verifying', { exact: true }).waitFor();
  const sample = await propagation(t, app, page, row);
  await checkpoint(row, 'ci', { pendingChecks: ['Browser checks'] });
  await agreement(page, row, 'ci', 'Waiting for CI');
  const tutorial = await details(page, row);
  const boss = await open(app, 'projectTab=boss');
  await boss
    .locator('#boss-targets')
    .getByText(/Waiting for CI/)
    .first()
    .waitFor();
  await contention(app, page, first, row);
  for (const [code, label] of [
    ['repair', 'Repairing'],
    ['merging', 'Merging'],
    ['confirmation', 'Confirming merge'],
  ]) {
    await checkpoint(row, code);
    await agreement(page, row, code, label);
  }
  await complete(app, page, row);
  writeFileSync(join(output, 'browser.json'), JSON.stringify({ sample, walkthroughs: [tutorial] }));
});
