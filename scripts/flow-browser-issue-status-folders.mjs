import { importBrowserIssue, removeBrowserIssue } from './flow-browser-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

async function setAttempt(service, entry, status, humanInput) {
  const flow = service.flows.read(service.flows.selected(entry.id));
  const block = flow.blocks.find(({ kind }) => kind === 'work');
  block.attempts = status
    ? [
        {
          id: 'status-fixture-' + entry.key,
          status,
          startedAt: '2026-11-21T15:00:00Z',
          result: humanInput ? { humanInput } : {},
        },
      ]
    : [];
  await service.flows.store.save(flow, flow.revision);
}

async function completeRoute(service, entry) {
  const flow = service.flows.read(service.flows.selected(entry.id));
  for (const block of flow.blocks) {
    if (['close', 'retro', 'cleanup'].includes(block.kind)) break;
    block.attempts = [
      { id: 'completed-' + block.id, status: 'completed', startedAt: '2026-11-21T15:00:00Z', result: {} },
    ];
  }
  await service.flows.store.save(flow, flow.revision);
}

async function writeFixture(project, service, folders, reports, entry) {
  const content = `---\nid: ${entry.id}\ntitle: Status ${entry.key}\nstate: ${entry.state || 'backlog'}\nfolder_id: ${folders[entry.folder].id}\n---\n\nStatus fixture.\n`;
  reports.set(entry.id, content);
  await importBrowserIssue(project, entry.id, content);
  if (entry.active) service.flows.active.set(entry.id, { blockId: 'held-fixture' });
  if (entry.waiting) service.flows.autoplay.set(entry.id, { mode: 'waiting', blockId: 'confirmation' });
}

export async function folderIssueProgressBrowserChecks({ page, project, service, output, candidate, screenshot }) {
  await ensureProjectStores(service);
  const folder = createIssueFolderSettings(project, 'Progress fixture');
  const active = { id: '20261129-folder-active', key: 'active', folder: 0, active: true };
  const idle = { id: '20261129-folder-idle', key: 'idle', folder: 0 };
  const fixtures = [active, idle];
  const reports = new Map();
  const list = page.getByRole('list', { name: 'Issues in this folder', exact: true });
  const row = ({ id }) => list.locator(`li:has(> div > [data-issue="${id}"])`);
  const spinner = (entry) => row(entry).locator('.active-spinner');
  const observe = () =>
    Promise.all(
      fixtures.map(async (entry) => ({
        id: entry.id,
        spinnerVisible: await spinner(entry).isVisible(),
      }))
    );
  try {
    for (const entry of fixtures) await writeFixture(project, service, [folder], reports, entry);
    await page.goto('/');
    await page.locator('[data-folder="Progress fixture"]').click();
    await row(idle).waitFor();
    await spinner(active).waitFor();
    const duringWork = await observe();
    assert.deepEqual(
      duringWork.map(({ spinnerVisible }) => spinnerVisible),
      [true, false]
    );
    const animation = await spinner(active).evaluate((element) => getComputedStyle(element).animationName);
    assert.notEqual(animation, 'none');
    await screenshot('folder-issue-progress-active');

    service.flows.active.delete(active.id);
    await setAttempt(service, active, 'stopped');
    await spinner(active).waitFor({ state: 'detached' });
    await row(active).waitFor();
    await row(idle).waitFor();
    const afterStop = await observe();
    assert.deepEqual(
      afterStop.map(({ spinnerVisible }) => spinnerVisible),
      [false, false]
    );
    await screenshot('folder-issue-progress-stopped');
    writeFileSync(
      join(output, 'folder-issue-progress.json'),
      JSON.stringify(
        {
          candidate,
          activity: 'Simulated active issue without a running Flow block',
          duringWork,
          animation,
          afterStop,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    await page.goto('about:blank');
    await removeFixtures(project, service, [folder], fixtures);
  }
}

async function createFixtures(project, service) {
  const folders = ['Status folder one', 'Status folder two'].map((name) => createIssueFolderSettings(project, name));
  const fixtures = [
    { key: 'running', folder: 0, active: true },
    { key: 'blocked', folder: 1, status: 'blocked' },
    { key: 'input', folder: 0, status: 'blocked', humanInput: { kind: 'human-input', message: 'Answer me.' } },
    { key: 'approval', folder: 1, state: 'needs-approval' },
    { key: 'confirmation', folder: 1, waiting: true },
    { key: 'uncertain', folder: 1, status: 'uncertain' },
    { key: 'paused', folder: 0, status: 'blocked', humanInput: { kind: 'human-input', message: 'Retained input.' } },
    { key: 'stopped', folder: 1, status: 'stopped' },
    { key: 'completed', folder: 0 },
    { key: 'failed', folder: 1, status: 'failed' },
  ].map((entry) => ({ ...entry, id: '20261121-status-' + entry.key }));
  const reports = new Map();
  for (const entry of fixtures) {
    await writeFixture(project, service, folders, reports, entry);
    if (entry.key === 'completed') await completeRoute(service, entry);
    else await setAttempt(service, entry, entry.status, entry.humanInput);
  }
  return { folders, fixtures, reports };
}

async function removeFixtures(project, service, folders, fixtures) {
  for (const folder of folders) rmSync(folder.directory, { recursive: true, force: true });
  for (const entry of fixtures) {
    service.flows.active.delete(entry.id);
    service.flows.autoplay.delete(entry.id);
    await removeBrowserIssue(project, entry.id);
  }
}

async function checkDirectStart(service, paused, running, expectMembers, expectIndicator) {
  const executor = service.flows.executor;
  const held = Promise.withResolvers();
  service.flows.executor = { run: () => held.promise, close() {} };
  try {
    const flow = service.flows.read(service.flows.selected(paused.id));
    const work = flow.blocks.find(({ kind }) => kind === 'work');
    await service.flows.action({ action: 'start', issueId: paused.id, blockId: work.id, revision: flow.revision });
    await expectMembers('in-progress-issues', [running.id, paused.id]);
    assert.equal(Boolean(service.flows.autoplay.get(paused.id)?.userPaused), false);
    const task = service.flows.active.get(paused.id).task;
    held.reject(Object.assign(Error('The fixture agent reported a terminal failure.'), { terminalStatus: 'failed' }));
    await task;
    await expectIndicator(paused, '×', 'failed');
  } finally {
    const task = service.flows.active.get(paused.id)?.task;
    held.resolve({ summary: 'Focused status fixture finished.' });
    await task;
    service.flows.executor = executor;
  }
}

async function checkStatusIndicators(page, fixtures, expectIndicator, screenshot) {
  const { id } = fixtures.find(({ key }) => key === 'completed');
  const completed = page.locator(`#open-issues [data-issue="${id}"]`);
  const completedIcon = completed.locator('[data-execution-status="implemented"]');
  await completedIcon.waitFor();
  assert.equal(await completedIcon.locator('svg path').getAttribute('d'), 'm3.5 8 3 3 6-6');
  const label = completed.getByRole('tooltip', { includeHidden: true });
  assert.equal(await label.textContent(), 'Implemented');
  assert.equal(await completed.getAttribute('aria-describedby'), await label.getAttribute('id'));
  const indicators = [{ id, state: 'completed', icon: 'check', accessibleName: await label.textContent() }];
  for (const [key, glyph, label] of [
    ['failed', '×', 'failed'],
    ['blocked', '⊘', 'blocked'],
    ['paused', 'Ⅱ', 'paused'],
    ['input', '◇', 'needs input'],
  ]) {
    const entry = fixtures.find((candidate) => candidate.key === key);
    indicators.push({ state: key, ...(await expectIndicator(entry, glyph, label)) });
  }
  for (const { id, state } of indicators.filter(({ state }) => ['failed', 'completed'].includes(state)))
    assert.equal(await page.locator(`#closed-issues [data-issue="${id}"]`).count(), 0, state + ' issue remains open');
  await screenshot('issue-status-indicators');
  return indicators;
}

async function checkFolderStatusIndicators(page, service, folders, fixtures, screenshot) {
  const memberList = page.getByRole('list', { name: 'Issues in this folder', exact: true });
  const folderRow = (id) => memberList.locator(`li:has(> input[value="${id}"]) > div`);
  const sidebarRow = (id) => page.locator(`#open-issues [data-issue="${id}"]`);
  const observeIcon = (element) => ({
    glyph: element.textContent.trim(),
    shape: element.querySelector('svg')?.innerHTML,
    label: element.getAttribute('aria-label'),
    color: getComputedStyle(element).color,
    animation: getComputedStyle(element).animationName,
  });
  async function checkIcon({ id }, selector, description) {
    const row = folderRow(id);
    const icon = row.locator(selector);
    await icon.waitFor({ timeout: 5000 });
    const observed = await icon.evaluate(observeIcon);
    assert.deepEqual(observed, await sidebarRow(id).locator(selector).evaluate(observeIcon));
    if (description) {
      const link = row.getByRole('link');
      await icon.hover();
      const tooltip = row.getByRole('tooltip');
      await tooltip.waitFor({ timeout: 5000 });
      assert.ok((await tooltip.textContent()).startsWith(description));
      assert.equal(await link.getAttribute('aria-describedby'), await tooltip.getAttribute('id'));
      await page.locator('#folder-workspace-title').hover();
    }
    return observed;
  }

  const completed = fixtures.find(({ key }) => key === 'completed');
  const observed = {};
  await page.locator(`[data-folder="${folders[0].name}"]`).click();
  observed.implemented = await checkIcon(completed, '[data-execution-status="implemented"]', 'Implemented');
  observed.input = await checkIcon(
    fixtures.find(({ key }) => key === 'input'),
    '.status-icon.needs-input'
  );
  observed.paused = await checkIcon(
    fixtures.find(({ key }) => key === 'paused'),
    '.status-icon.paused'
  );
  observed.running = await checkIcon(fixtures[0], '.active-spinner');
  assert.notEqual(observed.running.animation, 'none');
  const original = service.flows.read(service.flows.selected(completed.id));
  const merged = { pr: 123, branch: 'dev', revision: 'delivered-status-fixture', mergedAt: '2026-11-21T16:00:00Z' };
  const delivered = await service.flows.store.save(
    { ...original, destination: { branch: 'dev' }, merged },
    original.revision
  );
  try {
    observed.delivered = await checkIcon(completed, '[data-execution-status="delivered"]', 'Delivered');
    assert.notEqual(observed.delivered.color, observed.implemented.color);
    await screenshot('folder-issue-status');
  } finally {
    await service.flows.store.save(
      { ...original, reopen: { id: 'fixture-reopen', from: 'delivered-status-fixture' }, pastDeliveries: [{ merged }] },
      delivered.revision,
      { purpose: 'reopen' }
    );
  }
  await page.locator(`[data-folder="${folders[1].name}"]`).click();
  observed.blocked = await checkIcon(
    fixtures.find(({ key }) => key === 'blocked'),
    '.status-icon.blocked'
  );
  observed.failed = await checkIcon(
    fixtures.find(({ key }) => key === 'failed'),
    '.status-icon.failed'
  );
  return observed;
}

async function checkStatusCarets(page, screenshot, output, poll) {
  const regularCaret = page.locator('.sidebar-files .folder-disclosure').first();
  const caretStyle = (element) => {
    const style = getComputedStyle(element, '::before');
    return {
      content: style.content,
      clipPath: style.clipPath,
      width: style.width,
      height: style.height,
      transform: style.transform,
    };
  };
  await regularCaret.waitFor();
  if ((await regularCaret.getAttribute('aria-expanded')) === 'true') await regularCaret.click();
  await poll(
    () => regularCaret.getAttribute('aria-expanded'),
    (value) => value === 'false',
    'Regular folder collapsed'
  );
  const collapsedCaret = await regularCaret.evaluate(caretStyle);
  await regularCaret.click();
  await poll(
    () => regularCaret.getAttribute('aria-expanded'),
    (value) => value === 'true',
    'Regular folder expanded'
  );
  const expandedCaret = await regularCaret.evaluate(caretStyle);
  assert.notEqual(collapsedCaret.transform, expandedCaret.transform);
  const carets = [];
  for (const id of ['in-progress-issues', 'blocked-status-issues']) {
    const collection = page.locator('#' + id);
    const summary = collection.locator('summary');
    assert.notEqual(await collection.getAttribute('open'), null);
    await summary.click();
    await poll(
      () => collection.getAttribute('open'),
      (value) => value === null,
      id + ' collapsed'
    );
    assert.equal(await collection.getAttribute('open'), null);
    const collapsed = await summary.evaluate(caretStyle);
    await screenshot(id + '-collapsed');
    await summary.click();
    await poll(
      () => collection.getAttribute('open'),
      (value) => value !== null,
      id + ' expanded'
    );
    assert.notEqual(await collection.getAttribute('open'), null);
    const expanded = await summary.evaluate(caretStyle);
    carets.push({ id, collapsed, expanded });
    await screenshot(id + '-expanded');
  }
  writeFileSync(
    join(output, 'issue-status-carets.json'),
    JSON.stringify({ collapsedCaret, expandedCaret, carets }, null, 2) + '\n'
  );
  for (const caret of carets) {
    assert.deepEqual(caret.collapsed, collapsedCaret, caret.id + ' must use the regular collapsed caret.');
    assert.deepEqual(caret.expanded, expandedCaret, caret.id + ' must use the regular expanded caret.');
  }
}

export async function issueStatusFoldersBrowserChecks({
  page,
  project,
  service,
  poll,
  screenshot,
  output,
  candidate,
  runner,
}) {
  await ensureProjectStores(service);
  const { folders, fixtures, reports } = await createFixtures(project, service);
  async function members(id) {
    return page
      .locator('#' + id + ' [data-issue]')
      .evaluateAll((nodes) => nodes.map((node) => node.dataset.issue).sort());
  }
  async function expectMembers(id, expected) {
    await poll(
      () => members(id),
      (actual) => JSON.stringify(actual) === JSON.stringify(expected.toSorted()),
      id + ' membership'
    );
  }
  async function expectIndicator({ id }, glyph, label) {
    const icon = page.locator(`#open-issues [data-issue="${id}"] > .status-icon`);
    await icon.waitFor();
    await poll(
      () => icon.textContent(),
      (text) => text === glyph,
      id + ' status icon'
    );
    const visible = await icon.isVisible();
    const accessibleName = await icon.getAttribute('aria-label');
    assert.equal(accessibleName, label);
    assert.equal(visible, true);
    return { id, glyph: await icon.textContent(), accessibleName };
  }
  try {
    const paused = fixtures.find(({ key }) => key === 'paused');
    await service.flows.action({ action: 'pause', issueId: paused.id });
    const otherProject = join(output, 'other-project');
    mkdirSync(join(otherProject, '.issues'), { recursive: true });
    const foreignId = '20261121-status-other-project';
    writeFileSync(
      join(otherProject, '.issues', foreignId + '.md'),
      `---\nid: ${foreignId}\ntitle: Foreign blocked issue\nstate: needs-approval\n---\n`
    );
    await page.goto('/');
    await expectMembers('in-progress-issues', [fixtures[0].id]);
    const initialBlocked = fixtures
      .filter(({ key }) => ['blocked', 'input', 'confirmation', 'uncertain', 'failed'].includes(key))
      .map(({ id }) => id);
    await expectMembers('blocked-status-issues', initialBlocked);
    const approval = fixtures.find(({ key }) => key === 'approval');
    assert.equal(await page.locator('#open-issues [data-issue="' + approval.id + '"]').count(), 1);
    assert.equal(
      await page.locator('#blocked-status-issues .folder-count').textContent(),
      String(initialBlocked.length)
    );
    const order = await page
      .locator('#issue-list')
      .evaluate((node) => [...node.children].map((child) => child.id || child.getAttribute('aria-label')));
    assert.deepEqual(order.slice(0, 4), [
      'in-progress-issues',
      'blocked-status-issues',
      'Issue folder actions',
      'open-issues',
    ]);
    assert.equal(await page.locator('#issue-list [data-issue="' + foreignId + '"]').count(), 0);
    const initial = { running: await members('in-progress-issues'), blocked: await members('blocked-status-issues') };
    const indicators = await checkStatusIndicators(page, fixtures, expectIndicator, screenshot);
    const folderIndicators = await checkFolderStatusIndicators(page, service, folders, fixtures, screenshot);
    await checkDirectStart(service, paused, fixtures[0], expectMembers, expectIndicator);
    await setAttempt(service, paused, 'blocked', paused.humanInput);
    await service.flows.action({ action: 'pause', issueId: paused.id });
    await expectMembers('in-progress-issues', [fixtures[0].id]);
    await expectMembers('blocked-status-issues', initialBlocked);
    const running = fixtures[0];
    service.flows.active.delete(running.id);
    await setAttempt(service, running, 'blocked');
    await expectMembers('in-progress-issues', []);
    await expectMembers('blocked-status-issues', [...initialBlocked, running.id]);
    await service.flows.action({ action: 'pause', issueId: running.id });
    await expectMembers('blocked-status-issues', initialBlocked);
    await setAttempt(service, fixtures[1], 'stopped');
    await expectMembers(
      'blocked-status-issues',
      initialBlocked.filter((id) => id !== fixtures[1].id)
    );
    await checkStatusCarets(page, screenshot, output, poll);
    await screenshot('issue-status-folders');
    const assignments = fixtures.map(({ id }) => ({
      id,
      folder: service.flows.read(service.flows.selected(id)).folder,
    }));
    for (const [id, content] of reports) assert.equal(service.flows.selected(id).content, content);
    fixtures.forEach((entry, index) => assert.equal(assignments[index].folder, folders[entry.folder].name));
    writeFileSync(
      join(output, 'issue-status-folders-proof.json'),
      JSON.stringify(
        {
          sourceCommit: candidate.revision,
          sourceTree: candidate.tree,
          sourceClean: candidate.clean,
          sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
          observedAt: new Date().toISOString(),
          execution:
            'Disposable project reports, saved Flow attempts, and a held executor that rejects with a terminal failure. Status transitions observed through normal browser polling.',
          initial,
          indicators,
          folderIndicators,
          terminalAgentFailureShownAfterDirectStart: true,
          final: { running: await members('in-progress-issues'), blocked: await members('blocked-status-issues') },
          assignments,
          reportBytesUnchanged: true,
          directStartClearsPause: true,
          pausedExcluded: [paused.id, running.id],
          unapprovedExcluded: approval.id,
          foreignIssueExcluded: foreignId,
          sidebarOrder: order,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    await page.goto('about:blank');
    await removeFixtures(project, service, folders, fixtures);
  }
}
