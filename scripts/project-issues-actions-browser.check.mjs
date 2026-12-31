import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function openIssues({ browser, server, service }) {
  copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/project-issues');
  await page.locator('#search').waitFor();
  return page;
}

async function checkField(field, value, start, end = start) {
  assert.deepEqual(
    await field.evaluate((el) => [el.value, document.activeElement === el, el.selectionStart, el.selectionEnd]),
    [value, true, start, end]
  );
}

async function delaySearch(page, query) {
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(
    (url) => url.pathname === '/api/project-issues' && url.searchParams.get('search') === query,
    async (route) => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  return { held: held.promise, release: release.resolve };
}

const command = ['node', '--test', 'scripts/project-issues-actions-browser.check.mjs'];
const walkthroughs = [];
async function record(page, control, instruction, expected, act) {
  const recording = await captureTutorial('Factory', [
    { screen: page.locator('body'), control, instruction, expected, act },
  ]);
  walkthroughs.push({ ...recording, command });
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync('.issues/evidence/issues-actions.json', JSON.stringify({ walkthroughs }));
}

test(
  'Search issues retains the caret and selection across delayed matches and respects blur',
  { timeout: 30000 },
  async (t) => {
    const app = await flowChromeFixture(t);
    await savedIssue(app.service, 'orchid');
    await savedIssue(app.service, 'other');
    await writeBrowserIssue(app.service, { id: '20261218-report-only', title: 'Flower notes', body: 'orchid' });
    const page = await openIssues(app);
    const field = page.getByRole('searchbox');
    const notes = page.locator('[data-issue-row="20261218-report-only"]');
    const delayed = await delaySearch(page, 'orchid');
    await record(
      page,
      field,
      'Type in Search issues and edit the middle of the query.',
      'Title matches appear first. Report matches arrive without changing the selection.',
      async () => {
        await field.click();
        await page.keyboard.type('orcidz');
        await checkField(field, 'orcidz', 6);
        await page.keyboard.press('Backspace');
        await checkField(field, 'orcid', 5);
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.type('h');
        await checkField(field, 'orchid', 4);
        assert.deepEqual(
          await page
            .locator('[data-issue-row]')
            .allTextContents()
            .then((rows) => rows.map((row) => row.includes('Switch to orchid'))),
          [true]
        );
        await page.keyboard.press('Shift+ArrowLeft');
        await delayed.held;
        await checkField(field, 'orchid', 3, 4);
        delayed.release();
        await notes.waitFor();
        await checkField(field, 'orchid', 3, 4);
      }
    );
    const next = await delaySearch(page, 'orch');
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await next.held;
    await notes.waitFor({ state: 'hidden' });
    const other = page.locator('[data-queue-refresh]');
    await other.focus();
    next.release();
    await notes.waitFor();
    assert.ok(await other.evaluate((el) => el === document.activeElement));
    assert.equal(await field.inputValue(), 'orch');
  }
);

test('Issues row and bulk actions approve idle proposals and start only eligible planned routes', async (t) => {
  const app = await flowChromeFixture(t);
  const { flows, root } = app.service;
  const selected = (name) => flows.selected('20261218-flow-' + name);
  const state = (name) => selected(name).state;
  for (const name of ['single', 'queued', 'first', 'second', 'idle', 'blocked', 'untouched']) {
    await savedIssue(app.service, name, { blocked: name === 'blocked' });
    if (!['idle', 'blocked'].includes(name))
      await updateStoredIssueMetadata(root, selected(name), { state: 'needs-approval' });
  }
  const queue = flows.runCapacity.queue();
  await queue.configure(1);
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), flows.runCapacity.session);
  const page = await openIssues(app);
  const row = (name) => page.locator('[data-issue-row="20261218-flow-' + name + '"]');
  const buttons = (name) => row(name).getByRole('button');
  const action = (scope, name) => scope.getByRole('button', { name, exact: true });
  const pending = async () =>
    (await queue.read()).entries
      .filter((entry) => entry.state === 'queued')
      .map((entry) => entry.issueId)
      .sort();
  const sent = [];
  page.on('request', (request) => {
    if (!request.url().endsWith('/api/flow-action')) return;
    const { action, issueId } = request.postDataJSON();
    if (action !== 'destination-branches') sent.push([action, issueId]);
  });
  assert.deepEqual(await buttons('single').allTextContents(), ['Approve', 'Start']);
  assert.deepEqual(await buttons('idle').allTextContents(), ['Start']);
  assert.deepEqual(await buttons('blocked').allTextContents(), []);
  const approve = action(row('single'), 'Approve');
  await record(page, approve, 'Approve one issue.', 'The issue stays idle and Start remains available.', async () => {
    await approve.click();
    await approve.waitFor({ state: 'hidden' });
    assert.equal(state('single'), 'backlog');
    assert.match(await row('single').innerText(), /Backlog/);
    assert.deepEqual(await buttons('single').allTextContents(), ['Start']);
    assert.deepEqual(await pending(), []);
    assert.deepEqual(app.executions, []);
  });
  const start = action(row('queued'), 'Start');
  await record(
    page,
    start,
    'Start an issue awaiting approval.',
    'The issue gains approval and waits for a Run slot.',
    async () => {
      await start.click();
      await start.waitFor({ state: 'hidden' });
      assert.equal(state('queued'), 'backlog');
      assert.deepEqual(await pending(), [selected('queued').id]);
      assert.deepEqual(await buttons('queued').allTextContents(), []);
    }
  );
  for (const name of ['first', 'second', 'idle', 'blocked', 'queued']) await row(name).getByRole('checkbox').check();
  const bulk = action(page, 'Approve selected (2)');
  await record(
    page,
    bulk,
    'Approve the selected proposals.',
    'Only the two pending issues gain approval. Neither starts.',
    async () => {
      await bulk.click();
      await page.getByText('Approved 2 of 2.', { exact: true }).waitFor();
      assert.deepEqual(['first', 'second'].map(state), ['backlog', 'backlog']);
      assert.deepEqual(await pending(), [selected('queued').id]);
      assert.deepEqual(app.executions, []);
    }
  );
  const play = action(page, 'Start selected (3)');
  await record(
    page,
    play,
    'Start the eligible selected issues.',
    'Three idle issues join the queue. The blocked and queued issues stay unchanged.',
    async () => {
      await play.click();
      await page.getByText('Start accepted for 3 of 3.', { exact: true }).waitFor();
      assert.deepEqual(await pending(), ['first', 'second', 'idle', 'queued'].map((name) => selected(name).id).sort());
      assert.equal(state('untouched'), 'needs-approval');
      assert.deepEqual(app.executions, []);
      assert.deepEqual(sent.map(([action, id]) => action + ' ' + id.replace('20261218-flow-', '')).sort(), [
        'approve-issue first',
        'approve-issue second',
        'approve-issue single',
        'play first',
        'play idle',
        'play queued',
        'play second',
      ]);
    }
  );
  await queue.transition(holder);
  for (const name of ['first', 'second', 'idle', 'queued']) {
    await row(name).locator('[data-activity="implemented"]').waitFor({ timeout: 60000 });
    assert.deepEqual(
      flows
        .read(selected(name))
        .blocks.find((block) => block.id === 'work')
        .attempts.map((attempt) => attempt.status),
      ['completed']
    );
  }
  assert.deepEqual(
    app.executions.map((run) => run.block),
    Array(4).fill('work')
  );
});

test('A stale Start cannot approve a changed proposal and a fresh Start admits it', async (t) => {
  const app = await flowChromeFixture(t);
  const { flows, root } = app.service;
  const issue = await savedIssue(app.service, 'revised');
  const selected = () => flows.selected(issue.id);
  await updateStoredIssueMetadata(root, selected(), { state: 'needs-approval' });
  const page = await openIssues(app);
  const start = page.getByRole('button', { name: 'Start', exact: true });
  await page.route(
    '**/api/flow-action',
    async (route) => {
      await updateStoredIssueMetadata(root, selected(), { title: 'Revised proposal' });
      await route.continue();
    },
    { times: 1 }
  );
  await start.click();
  await page
    .getByRole('status')
    .filter({ hasText: /changed/ })
    .waitFor();
  assert.equal(selected().state, 'needs-approval');
  assert.deepEqual(app.executions, []);
  await start.click();
  await start.waitFor({ state: 'hidden' });
  assert.equal(selected().state, 'backlog');
  await page.locator('[data-activity="implemented"]').waitFor({ timeout: 20000 });
  assert.deepEqual(
    app.executions.map((run) => run.block),
    ['work']
  );
});
