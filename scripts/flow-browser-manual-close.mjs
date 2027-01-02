import { captureTutorial } from './capture-tutorial.mjs';
import { fixtureRoute } from './flow-browser-routes.mjs';
import assert from 'node:assert/strict';
import { cpSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { deliveryTarget } from './factory-ui/flow-block-data.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { withBrowserScenarioFixture, withProjectIssuesMode } from './flow-browser-scenario-fixture.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';

export async function manualCloseBrowserChecks({ page, project, service, output, root, poll, screenshot }) {
  return withBrowserScenarioFixture({ project, service }, async () => {
    prepareClosureProject(service, project, root);
    const executions = [];
    service.flows.executor = {
      async run({ block }) {
        executions.push(block.kind);
        return {
          summary: 'Fixture Factory Merge completed.',
          result:
            block.kind === 'merge'
              ? {
                  mergeOrigin: 'factory-confirmed',
                  pr: 91,
                  revision: 'confirmed-merge',
                  head: 'verified-head',
                  branch: 'dev',
                  mergedAt: new Date().toISOString(),
                  url: 'https://github.com/test/fixture/pull/91',
                }
              : {},
        };
      },
      close() {},
    };
    const observations = [];
    for (const automatic of [false, true]) {
      const id = '20261122-manual-close-' + automatic;
      await writeBrowserIssue(service, {
        id,
        title: 'Close after Merge ' + automatic,
        body: 'Committed as ' + git(project, 'rev-parse', 'HEAD'),
      });
      const flows = service.flows;
      let flow = flows.read(flows.selected(id));
      const merge = flow.blocks.find((block) => block.kind === 'merge');
      flow.blocks.slice(0, flow.blocks.indexOf(merge)).forEach((block) => {
        block.attempts.push({
          id: 'fixture-completed-' + block.id,
          status: 'completed',
          startedAt: '2026-11-22T19:00:00Z',
          endedAt: '2026-11-22T19:01:00Z',
          summary: 'Fixture delivery prerequisite completed.',
        });
      });
      await flows.store.save(flow, flow.revision);
      await page.goto('/?issue=' + id);
      await page.locator('[data-block="request"]').click();
      const checkbox = page.locator('#auto-close-setting');
      assert.equal(await checkbox.isChecked(), false);
      const close = page.locator('[data-close-issue]');
      await close.waitFor();
      if (automatic) {
        await checkbox.check();
        await poll(() => flows.read(flows.selected(id)).autoClose, Boolean, 'Auto-close opt-in was not saved.');
        await close.waitFor({ state: 'hidden' });
      }
      flow = flows.read(flows.selected(id));
      await flows.action({ issueId: id, revision: flow.revision, action: 'start', blockId: merge.id });
      await poll(() => !flows.active.has(id), Boolean, 'Merge did not finish.');
      const completed = flows.read(flows.selected(id)).blocks.find((block) => block.id === merge.id);
      assert.equal(completed.attempts.at(-1).status, 'completed');
      assert.equal(completed.attempts.at(-1).result.mergeOrigin, 'factory-confirmed');
      await page.reload();
      await page
        .locator('#issue-title')
        .filter({ hasText: 'Close after Merge ' + automatic })
        .waitFor();
      observations.push(
        await (automatic ? checkAutomaticClose : checkManualClose)({
          page,
          flows,
          id,
          close,
          poll,
          screenshot,
        })
      );
    }
    const bulkClosure = await checkResolvedBulkClosure({ page, project, service, poll, screenshot });
    writeFileSync(
      join(output, 'manual-close.json'),
      JSON.stringify(
        {
          sourceCommit: git(root, 'rev-parse', 'HEAD'),
          sourceDiff: git(root, 'diff', '--', 'scripts/factory-ui/flow-ui.js', 'scripts/factory-ui/flow.css'),
          fixture: 'Real Flow service and browser with a fixture executor replacing Merge, Retro and Cleanup.',
          executions,
          observations,
          bulkClosure,
        },
        null,
        2
      )
    );
  });
}

async function seedResolvedIssue(service, id, label, revision) {
  await writeBrowserIssue(service, { id, title: label, body: 'Committed as ' + revision });
  const { flows } = service;
  const flow = flows.read(flows.selected(id));
  flow.merged = { pr: 92, revision, branch: deliveryTarget(flow).branch, mergedAt: new Date().toISOString() };
  await flows.store.save(flow, flow.revision);
}

async function checkResolvedBulkClosure({ page, project, service, poll, screenshot }) {
  const revision = git(project, 'rev-parse', 'HEAD');
  const ids = ['one', 'two', 'retro', 'untouched', 'extra', 'individual'].map(
    (suffix) => '20261122-resolved-bulk-' + suffix
  );
  const [first, second, retro, untouched, extra, individual] = ids;
  for (const [index, title] of [
    'Bulk plain one',
    'Bulk plain two',
    'Bulk retro',
    'Unselected resolved issue',
    'Second bulk retro',
    'Individual retro',
  ].entries())
    await seedResolvedIssue(service, ids[index], title, revision);
  return withProjectIssuesMode(page, async () => {
    await page.goto('/?projectTab=issues');
    const frame = page.frameLocator('#project-issues iframe');
    await frame.getByRole('button', { name: 'Resolved', exact: true }).click();
    const select = (id) => frame.locator(`[data-select-issue="${id}"]`);
    const close = frame.getByRole('button', { name: 'Close', exact: true });
    const search = frame.getByRole('searchbox', { name: 'Search issues' });
    await select(untouched).waitFor();
    assert.equal(await close.count(), 0);
    await search.fill('Bulk plain');
    await frame.getByRole('button', { name: 'Select all', exact: true }).click();
    assert.equal(await select(first).isChecked(), true);
    assert.equal(await select(second).isChecked(), true);
    const dialog = frame.getByRole('dialog', { name: 'Close resolved issues' });
    await close.click();
    await dialog.getByText('Close without acceptance.', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(service.flows.selected(first).closed, false);
    await close.click();
    await dialog.getByRole('button', { name: 'Close selected', exact: true }).click();
    await dialog.getByText('Closed.', { exact: false }).last().waitFor();
    await dialog.getByRole('button', { name: 'Dismiss' }).click();
    for (const id of [first, second]) await select(id).waitFor({ state: 'detached' });
    await search.fill('');
    const overlap = await checkRetroCapacity({
      page,
      service,
      poll,
      screenshot,
      frame,
      dialog,
      select,
      individual,
      bulk: [retro, extra],
    });
    for (const id of [first, second, retro, extra]) {
      const issue = service.flows.selected(id);
      assert.equal(issue.closure.reason, 'without-acceptance');
      const closing = await poll(
        () => service.flows.read(service.flows.selected(id)).closing,
        (state) => state?.complete || state?.error,
        'Bulk closure did not finish for ' + id,
        60_000
      );
      assert.equal(closing.complete, true, closing.error);
      assert.equal(closing.retro, [retro, extra].includes(id));
    }
    const failed = service.flows.read(service.flows.selected(individual));
    assert.equal(failed.blocks.find((block) => block.kind === 'retro').attempts.at(-1).status, 'blocked');
    assert.equal(failed.blocks.find((block) => block.kind === 'cleanup').attempts.length, 0);
    assert.equal(service.flows.selected(untouched).closed, false);
    return { closedWithoutRetro: [first, second], overlap, closedWithRetro: [retro, extra], leftOpen: untouched };
  });
}

async function checkAutomaticClose({ page, flows, id, close, poll, screenshot }) {
  await poll(() => flows.selected(id).closed, Boolean, 'Opted-in issue did not close automatically.');
  await poll(() => !flows.closureBusy(id), Boolean, 'Automatic cleanup did not finish.');
  assert.equal(flows.selected(id).closure.reason, 'fixed');
  await page.reload();
  await page.locator('#issue-title').filter({ hasText: 'Close after Merge true' }).waitFor();
  assert.equal(
    await page.locator('#merged-issue-notice').isVisible(),
    false,
    'Closed issues must not ask to close again.'
  );
  assert.equal(await close.count(), 0);
  assert.equal(await page.locator('#issue-closure-dialog[open]').count(), 0);
  await screenshot('automatic-close-no-prompt');
  return { automatic: true, closed: true, reason: 'fixed', manualPrompt: false };
}

async function checkManualClose({ page, flows, id, close, screenshot }) {
  assert.equal(flows.selected(id).closed, false);
  await page
    .locator('#issue-subtitle')
    .filter({ hasText: /^Delivered\b/ })
    .waitFor();
  await withProjectIssuesMode(page, async () => {
    await page.getByRole('tab', { name: 'Issues', exact: true }).click();
    const issues = page.frameLocator('#project-issues iframe');
    await issues.getByRole('button', { name: 'Resolved', exact: true }).click();
    const issueRow = issues.locator('[data-issue-row="' + id + '"]');
    await issueRow.getByText('Delivered · Resolved', { exact: true }).waitFor();
    await screenshot('factory-merge-resolved-issues');
    await issueRow.getByRole('link').click();
    await close.waitFor();
  });
  assert.equal(await close.isEnabled(), true);
  const beforeClose = await close.evaluate((button) => {
    const prompt = button.closest('.graph-manual-close');
    const card = document.querySelector('[data-node="close"]');
    const a = prompt.getBoundingClientRect();
    const b = card.getBoundingClientRect();
    return {
      nextRowContainsClose: prompt.nextElementSibling.contains(card),
      aboveClose: a.bottom <= b.top,
      text: prompt.textContent,
    };
  });
  assert.equal(beforeClose.nextRowContainsClose, true);
  assert.equal(beforeClose.aboveClose, true);
  assert.match(beforeClose.text, /Closing is manual/);
  await close.scrollIntoViewIfNeeded();
  await screenshot('manual-close-after-merge');
  const dialog = page.getByRole('dialog', { name: /^Close / });
  const contextRoute = '**/api/issue-closure?**';
  const unavailable = (route) => route.abort();
  const removeUnavailable = await fixtureRoute(page, contextRoute, unavailable);
  try {
    await close.click();
    await dialog.locator('#closure-reason').waitFor({ timeout: 5000 });
    assert.equal(await dialog.locator('#closure-reason').inputValue(), 'without-acceptance');
    assert.equal(await dialog.locator('#confirm-issue-closure').isEnabled(), true);
  } finally {
    await removeUnavailable();
  }
  assert.equal(flows.selected(id).closed, false);
  const retroAlignment = await checkRetroAlignment(dialog);
  await screenshot('manual-close-confirmation');
  await dialog.locator('#cancel-issue-closure').click();
  assert.equal(flows.selected(id).closed, false);
  const confirmation = '**/api/issue-decision';
  const submitted = Promise.withResolvers();
  const holdConfirmation = async (route) => {
    submitted.resolve(route);
  };
  const removeConfirmation = await fixtureRoute(page, confirmation, holdConfirmation);
  await close.click();
  await dialog.locator('#confirm-issue-closure').click();
  const request = await submitted.promise;
  try {
    await dialog.waitFor({ state: 'hidden' });
    await close.click();
    assert.equal(await dialog.isVisible(), false, 'A pending Close cannot be submitted twice from this page.');
    await page.getByText('Factory is still waiting for the earlier Close request.', { exact: true }).waitFor();
    await request.fulfill({ status: 400, json: { error: 'The test rejected the pending close.' } });
    await page.getByText('The test rejected the pending close.').waitFor();
    assert.equal(flows.selected(id).closed, false);
  } finally {
    await removeConfirmation();
  }
  await checkLostCloseResponse({ page, dialog, close, flows, id });
  return {
    automatic: false,
    resolvedInFlowAndIssues: true,
    closed: true,
    confirmationOpened: true,
    cancellationKeptOpen: true,
    recoveredAfterTimeout: true,
    retroAlignment,
    ...beforeClose,
  };
}

async function checkLostCloseResponse({ page, dialog, close, flows, id }) {
  const saved = Promise.withResolvers();
  const route = '**/api/issue-decision';
  const removeRoute = await fixtureRoute(page, route, async (request) => {
    try {
      const response = await request.fetch();
      assert.equal(response.status(), 200, await response.text());
      saved.resolve();
    } catch (error) {
      saved.reject(error);
    }
  });
  try {
    await page.evaluate(() => {
      const timeout = AbortSignal.timeout;
      AbortSignal.timeout = (ms) => {
        if (ms !== 30000) return timeout(ms);
        const controller = new AbortController();
        window.expireCloseResponse = () => controller.abort(new DOMException('Timed out', 'TimeoutError'));
        return controller.signal;
      };
    });
    await close.click();
    await dialog.locator('#confirm-issue-closure').click();
    await saved.promise;
    assert.equal(flows.selected(id).closure.reason, 'without-acceptance');
    assert.equal(flows.selected(id).closed, true);
    await page.evaluate(() => window.expireCloseResponse());
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('Issue closed.', { exact: true }).waitFor();
    assert.equal(await close.count(), 0);
  } finally {
    await removeRoute();
  }
}

export function prepareClosureProject(service, project, root) {
  initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
  const preferences = join(project, '.issues/preferences.json');
  if (!existsSync(preferences)) writeFileSync(preferences, '{"commit":true}');
  const helper = '.agents/skills/issues/scripts';
  cpSync(join(root, helper), join(project, helper), { recursive: true });
}

async function checkRetroAlignment(dialog) {
  const checkbox = dialog.locator('#run-closure-retro');
  const before = await checkbox.isChecked();
  const offset = await checkbox.evaluate((input) => {
    const label = input.labels[0];
    const range = document.createRange();
    range.selectNode(label.lastChild);
    const box = input.getBoundingClientRect();
    const text = range.getBoundingClientRect();
    return Math.abs(box.top + box.height / 2 - text.top - text.height / 2);
  });
  assert.ok(offset <= 2, 'The retro checkbox and its label have aligned vertical centers.');
  await checkbox.click();
  assert.equal(await checkbox.isChecked(), !before);
  await checkbox.click();
  assert.equal(await checkbox.isChecked(), before);
  return { verticalOffset: offset, toggled: true };
}

async function checkRetroCapacity({ page, service, poll, screenshot, frame, dialog, select, individual, bulk }) {
  const { flows } = service;
  const queue = flows.runCapacity.queue();
  const { limit } = await queue.read();
  const fail = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const started = [];
  const original = flows.executor;
  flows.executor = {
    ...original,
    async run(ctx) {
      if (ctx.block.kind !== 'retro') return original.run(ctx);
      started.push(ctx.issue.id);
      if (ctx.issue.id === individual) {
        await fail.promise;
        throw Error('Individual Retro failed');
      }
      await finish.promise;
      return { summary: 'Bulk Retro completed.', result: { recommendations: [] } };
    },
  };
  try {
    await queue.configure(2);
    await page.goto('/?issue=' + individual);
    await page.locator('[data-close-issue]').click();
    await page.locator('#run-closure-retro').check();
    await page.locator('#confirm-issue-closure').click();
    await poll(
      () => started,
      (ids) => ids.includes(individual),
      'Individual Retro did not start.'
    );
    await page.goto('/?projectTab=issues');
    await frame.getByRole('button', { name: 'Resolved', exact: true }).click();
    for (const id of bulk) await select(id).check();
    await frame.getByRole('button', { name: 'Close with retro(s)', exact: true }).click();
    await screenshot('resolved-bulk-closure-confirmation');
    const control = dialog.getByRole('button', { name: 'Close with retro(s)', exact: true });
    const tutorial = await captureTutorial('Factory', [
      {
        screen: dialog,
        control,
        instruction: 'Confirm Close with retro(s) for the selected issues.',
        expected:
          'Both issues close without acceptance. One Retro runs alongside the individual Retro and the other waits for a slot.',
        async act() {
          await control.click();
          await dialog.getByText('Closed with Retro.', { exact: false }).nth(1).waitFor();
          await poll(
            () => started,
            (ids) => ids.length === 2,
            'Expected two overlapping Retros.'
          );
        },
      },
    ]);
    const before = await poll(
      async () =>
        (await queue.read()).entries.filter((e) => e.blockId === 'closure-retro').map((e) => [e.issueId, e.state]),
      (rows) => rows.length === 3,
      'Missing Retro requests.'
    );
    assert.equal(before.filter(([, state]) => state === 'granted').length, 2);
    const waiting = before.find(([, state]) => state === 'queued')[0];
    assert.ok(bulk.includes(waiting));
    fail.resolve();
    await poll(
      () => started,
      (ids) => ids.includes(waiting),
      'The waiting Retro did not start after failure.'
    );
    const after = (await queue.read()).entries.filter((e) => e.state === 'granted').map((e) => e.issueId);
    assert.deepEqual(after.sort(), bulk.toSorted());
    return { before, after, tutorial };
  } finally {
    fail.resolve();
    finish.resolve();
    await queue.configure(limit);
    flows.executor = original;
  }
}
