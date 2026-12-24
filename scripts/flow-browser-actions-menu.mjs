import { importBrowserIssue } from './flow-browser-fixture.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import assert from 'node:assert/strict';
import { cleanProjectAssetUploads, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { readStoreConfig, writeStoreConfig } from './factory-ui/stores/config.mjs';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';

function actionCardsWithoutDeletionHistory(dialog) {
  return dialog.locator('.server-action-card').filter({
    hasNot: dialog.page().getByText(/^(completed|failed) · project-issue-deletion$/),
  });
}

async function checkCapacity(page, capacity, limit, expected, actions) {
  await capacity.configure(limit);
  await page.goto('/?projectTab=boss');
  const queue = page.locator('#boss-run-queue').getByText(expected, { exact: true });
  await queue.waitFor({ timeout: 5000 });
  const header = page.locator('.factory-header');
  const count = header.getByRole('button', { name: actions + ' open actions', exact: true });
  await count.waitFor();
  const toggle = header.locator('[data-server-toggle]');
  await toggle.waitFor();
  const row = await header.locator('.project-actions-row').innerText();
  assert.doesNotMatch(await header.innerText(), /Run slots? in use|No limit/i);
  const box = await count.boundingBox();
  const gap = (await toggle.boundingBox()).x - box.x - box.width;
  assert.equal(gap, 8, 'Only the normal button spacing remains');
  return { row, gap, queue: await queue.innerText() };
}

async function captureActions(page, control, dialog) {
  return captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Select the open actions count beside the Factory playback button.',
      expected: 'The Action list opens. Run capacity stays in the Boss Run queue.',
      async act() {
        await control.click();
        await dialog.waitFor();
        await dialog.getByText('Waiting for the Boss Merge slot.').waitFor();
      },
    },
  ]);
}

export async function actionsMenuBrowserChecks({ page, project, service, poll, screenshot, output }) {
  initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
  await ensureProjectStores(service);
  const capacity = service.flows.runCapacity.queue();
  const { limit: originalLimit } = await capacity.read();
  const previous = service.flows.executor;
  const pending = new Map();
  const ids = ['20261120-actions-first', '20261120-actions-second'];
  const titles = ['Boss batch · 51e2aef2', 'Group: Inbox'];
  const labels = ['Merge', 'Work'];
  const actionList = '**/api/server-actions';
  const waitingReason = 'Waiting for the Boss Merge slot.';
  const enablePause = async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const items = await response.json();
    const example = items.find((item) => item.blockId && item.issues[0]?.id === ids[0]);
    if (example) example.canPause = true;
    await route.fulfill({ response, json: items });
  };
  service.flows.executor = {
    async run({ issue, waitAtCheckpoint }) {
      const deferred = Promise.withResolvers();
      pending.set(issue.id, deferred);
      if (issue.id === ids[0]) await waitAtCheckpoint(waitingReason, () => deferred.promise);
      else await deferred.promise;
      return { summary: 'Held action finished.' };
    },
    close() {},
  };
  try {
    const readings = [
      await checkCapacity(page, capacity, null, '0 running · No limit', 0),
      await checkCapacity(page, capacity, 3, '0 of 3 Run slots granted', 0),
    ];
    for (const [index, id] of ids.entries()) {
      await importBrowserIssue(
        project,
        id,
        `---\nid: ${id}\ntitle: "${titles[index]}"\nstate: backlog\ncreated: 2026-11-20T12:00:00Z\n---\n\n## Original request\n\nCheck action visibility.\n`,
        'open',
        [256, 319][index]
      );
    }
    for (const [index, id] of ids.entries()) {
      const issue = service.flows.selected(id);
      const flow = service.flows.read(issue);
      const block = flow.blocks.find(({ kind }) => kind === 'work');
      block.label = labels[index];
      const saved = await service.flows.store.save(flow, flow.revision);
      await service.flows.action({ action: 'start', issueId: id, blockId: block.id, revision: saved.revision });
    }
    await poll(
      () => pending.size,
      (size) => size === 2,
      'Both Flow executions started'
    );
    assert.equal(service.serverControl.status().actions, 2);
    await poll(
      async () => (await capacity.find(ids[0]))?.state,
      (state) => state === 'waiting',
      'Merge releases its Run slot while waiting'
    );
    readings.push(
      await checkCapacity(page, capacity, null, '1 running · No limit', 2),
      await checkCapacity(page, capacity, 1, '1 of 1 Run slots granted', 2),
      await checkCapacity(page, capacity, 3, '1 of 3 Run slots granted', 2)
    );
    await page.route(actionList, enablePause);
    await page.goto('/');
    const actions = page.getByRole('button', { name: '2 open actions', exact: true });
    await actions.waitFor();
    await page.context().clearCookies({ name: /^timey_factory_/ });
    const expired = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/server-actions' && response.status() === 400
    );
    const dialog = page.getByRole('dialog', { name: 'Action list', exact: true });
    const tutorial = await captureActions(page, actions, dialog);
    assert.match((await (await expired).json()).error, /session expired/);
    await screenshot('actions-menu-open');
    await poll(
      () => actionCardsWithoutDeletionHistory(dialog).count(),
      (count) => count === 2,
      'Both running actions appear'
    );
    const feedback = dialog.locator('[data-actions-empty]');
    const feedbackBefore = await feedback.boundingBox();
    const example = await checkRunningRow(dialog, service.flows, ids[0], 'Merge');
    const waiting = dialog.getByText(waitingReason, { exact: true });
    await waiting.waitFor();
    const capacityEvidence = {
      readings,
      actions: await actions.innerText(),
      waiting: await waiting.innerText(),
    };
    const other = await checkRunningRow(dialog, service.flows, ids[1]);
    const layout = await checkActionLayout(dialog, example, poll);
    await screenshot('actions-menu-two-running');
    pending.get(ids[0]).resolve();
    await poll(
      () => service.flows.active.size,
      (size) => size === 1,
      'First Flow execution finished'
    );
    await poll(
      () => actionCardsWithoutDeletionHistory(dialog).count(),
      (count) => count === 1,
      'Open menu removes finished work'
    );
    assert.match(await dialog.innerText(), /#319: Group: Inbox: Work/);
    assert.equal((await feedback.boundingBox()).height, feedbackBefore.height);
    const navigation = await followActionLinks(page, dialog, other);
    writeFileSync(
      join(output, 'actions-menu-proof.json'),
      JSON.stringify(
        {
          example,
          other,
          layout,
          navigation,
          capacity: capacityEvidence,
          walkthroughs: [{ ...tutorial, command: ['node', 'scripts/flow-browser.mjs', '--actions-menu'] }],
        },
        null,
        2
      )
    );
  } finally {
    await page.unroute(actionList, enablePause);
    const tasks = ids.map((id) => service.flows.active.get(id)?.task).filter(Boolean);
    for (const deferred of pending.values()) deferred.resolve();
    await Promise.allSettled(tasks);
    await capacity.configure(originalLimit);
    service.flows.executor = previous;
  }
}

export async function artifactCleanupActionsBrowserChecks({ page, project, service, poll, screenshot, output }) {
  initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
  await ensureProjectStores(service);
  const id = '20261120-artifact-cleanup-actions';
  const executing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const previous = service.flows.executor;
  service.flows.executor = {
    async run() {
      executing.resolve();
      await finish.promise;
      return { summary: 'Held action finished.' };
    },
    close() {},
  };
  try {
    await importBrowserIssue(
      project,
      id,
      `---\nid: ${id}\ntitle: Run alongside cleanup\nstate: backlog\n---\n\n## Original request\n\nCheck the running count.\n`,
      'open',
      320
    );
    const flow = service.flows.read(service.flows.selected(id));
    const block = flow.blocks.find(({ kind }) => kind === 'work');
    await service.flows.action({ action: 'start', issueId: id, blockId: block.id, revision: flow.revision });
    await executing.promise;
    const cleanup = await prepareArtifactCleanup(project, service);
    try {
      await page.goto('/');
      await page.getByRole('button', { name: '1 open action', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Action list', exact: true });
      const runningRow = await checkRunningRow(dialog, service.flows, id);
      await checkArtifactCleanup({ page, cleanup, poll, screenshot, output, runningRow });
    } finally {
      await cleanup.close();
    }
  } finally {
    const task = service.flows.active.get(id)?.task;
    finish.resolve();
    await Promise.allSettled([task]);
    service.flows.executor = previous;
  }
}

async function prepareArtifactCleanup(project, service) {
  const { revision, ...config } = readStoreConfig(project);
  const path = join(project, '.issues/stores.json');
  const previous = existsSync(path) ? readFileSync(path) : null;
  const bucket = 'actions-menu-cleanup-fixture';
  writeStoreConfig(
    project,
    {
      ...config,
      stores: [
        ...config.stores,
        { id: 'cleanup-s3', label: 'Cleanup fixture', kind: 's3', bucket, region: 'us-east-1' },
      ],
    },
    { expectedRevision: revision }
  );
  const release = Promise.withResolvers();
  const deleting = Promise.withResolvers();
  const scanning = Promise.withResolvers();
  const releaseScan = Promise.withResolvers();
  const sha256 = 'a'.repeat(64);
  const bytes = 1;
  const send = S3Client.prototype.send;
  S3Client.prototype.send = async (command) => {
    assert.equal(command.input.Bucket, bucket);
    switch (command.constructor.name) {
      case 'GetBucketVersioningCommand':
        return {};
      case 'HeadObjectCommand':
        return { ContentLength: bytes, ETag: '"fixture"' };
      case 'DeleteObjectsCommand':
        deleting.resolve(command.input.Delete.Objects);
        await release.promise;
        return {};
      default:
        assert.fail('Unexpected S3 command ' + command.constructor.name);
    }
  };
  let task;
  let restoreRegistry;
  async function close() {
    releaseScan.resolve();
    release.resolve();
    await task?.catch(() => {});
    restoreRegistry?.();
    S3Client.prototype.send = send;
    if (previous) writeFileSync(path, previous);
    else rmSync(path, { force: true });
    await ensureProjectStores(service, { fresh: true });
  }
  try {
    const stores = await ensureProjectStores(service, { fresh: true });
    const upload = await stores.artifactStores.get('cleanup-s3').describeUpload({ sha256, bytes });
    const registry = stores.assetUploadRegistry();
    await registry.registerArtifactUpload(upload, { released: true });
    const list = registry.list;
    registry.list = async (prefix, ...args) => {
      if (prefix === 'artifact-uploads/') {
        scanning.resolve();
        await releaseScan.promise;
      }
      return list(prefix, ...args);
    };
    restoreRegistry = () => {
      registry.list = list;
    };
    return {
      start() {
        task = cleanProjectAssetUploads(service);
        const premature = task.then(() => assert.fail('Artifact cleanup finished before reaching its hold point.'));
        return {
          scanning: Promise.race([scanning.promise, premature]),
          async deleteObject() {
            releaseScan.resolve();
            const deleted = await Promise.race([deleting.promise, premature]);
            assert.deepEqual(deleted, [{ Key: upload.objectKey, ETag: '"fixture"' }]);
            return deleted;
          },
          async finish() {
            release.resolve();
            assert.equal(await task, 1);
          },
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function checkArtifactCleanup({ page, cleanup, poll, screenshot, output, runningRow }) {
  const header = page.locator('#project-actions');
  const dialog = page.getByRole('dialog', { name: 'Action list', exact: true });
  assert.equal(await header.textContent(), '1 open action');
  const sweep = cleanup.start();
  await sweep.scanning;
  await poll(
    () => header.textContent(),
    (text) => text === '2 open actions',
    'Header counts artifact cleanup',
    5000
  );
  const flow = dialog.getByRole('link', { name: runningRow.summary, exact: true });
  const artifact = dialog.locator('.server-action-card').filter({ hasText: 'Artifact cleanup' });
  await flow.waitFor();
  await artifact.getByText('running · asset-cleanup', { exact: true }).waitFor({ timeout: 5000 });
  const deleted = await sweep.deleteObject();
  const during = {
    header: await header.textContent(),
    rows: await actionCardsWithoutDeletionHistory(dialog).allInnerTexts(),
  };
  assert.equal(during.rows.length, 2);
  await screenshot('actions-menu-artifact-cleanup');
  await sweep.finish();
  await poll(
    () => header.textContent(),
    (text) => text === '1 open action',
    'Header drops completed artifact cleanup',
    5000
  );
  const completed = artifact.getByText('completed · asset-cleanup', { exact: true });
  await completed.waitFor({ timeout: 5000 });
  writeFileSync(
    join(output, 'actions-menu-artifact-cleanup.json'),
    JSON.stringify(
      { during, after: { header: await header.textContent(), cleanup: await completed.textContent() }, deleted },
      null,
      2
    )
  );
}

async function checkActionLayout(dialog, row, poll) {
  const name = dialog.getByRole('link', { name: '#256: Boss batch · 51e2aef2: Merge', exact: true });
  assert.equal(await name.innerText(), row.summary);
  const card = name.locator('xpath=ancestor::article');
  const clock = card.locator('time');
  const start = await clock.textContent();
  assert.match(start, /^\d{2}:\d{2}$/);
  await poll(
    () => clock.textContent(),
    (text) => text !== start,
    'Running action elapsed time updates in the open list'
  );
  const labels = ['Stop', 'Restart', 'Skip', 'Cancel', 'Pause issue', 'Steer'];
  for (const label of labels) {
    const button = card.getByRole('button', { name: label, exact: true });
    assert.equal(await button.textContent(), '');
    assert.equal(await button.locator('svg').isVisible(), true);
    assert.equal(await button.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)');
  }
  const lines = await name.evaluate((element) => {
    const text = document.createRange();
    text.selectNodeContents(element);
    return text.getClientRects().length;
  });
  assert.equal(lines, 1, 'The Boss batch action name fits on one line beside Action output');
  await card.getByRole('link', { name: 'Action output' }).focus();
  await dialog.page().keyboard.press('Tab');
  const pause = card.getByRole('button', { name: 'Pause issue', exact: true });
  assert.equal(
    await pause.evaluate((button) => {
      const style = getComputedStyle(button);
      return button.matches(':focus-visible') && style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) > 0;
    }),
    true,
    'Tab reveals a visible focus ring on the enabled icon button'
  );
  return { lines, start, updated: await clock.textContent() };
}

async function checkRunningRow(dialog, flows, id, label = 'Work') {
  const { issueNumber, title } = flows.selected(id);
  const summary = dialog.getByRole('link', { name: `#${issueNumber}: ${title}: ${label}`, exact: true });
  await summary.waitFor();
  const card = summary.locator('xpath=ancestor::article');
  assert.equal(await card.count(), 1);
  const issueHref = await summary.getAttribute('href');
  assert.equal(issueHref, `/?issue=${encodeURIComponent(id)}`);
  assert.equal(await card.locator('h3').count(), 0);
  assert.equal(await card.getByRole('link').count(), 2);
  assert.equal(await card.locator('button:enabled').count(), label === 'Merge' ? 1 : 0);
  const href = await card.getByRole('link', { name: 'Action output', exact: true }).getAttribute('href');
  assert.equal(href, `${issueHref}&block=${encodeURIComponent(flows.active.get(id).blockId)}`);
  return { summary: await summary.innerText(), issueHref, href };
}

async function followActionLinks(page, dialog, row) {
  await dialog.getByRole('link', { name: row.summary, exact: true }).click();
  await page.waitForURL(new URL(row.issueHref, page.url()).href);
  await page.locator('#issue-heading').getByRole('heading', { name: 'Group: Inbox', exact: true }).waitFor();
  const issue = page.url();
  await page.getByRole('button', { name: '1 open action', exact: true }).click();
  await dialog.getByRole('link', { name: 'Action output', exact: true }).click();
  await page.waitForURL(new URL(row.href, page.url()).href);
  return { issue, actionOutput: page.url() };
}
