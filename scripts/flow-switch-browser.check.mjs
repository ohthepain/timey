import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { git } from './factory-ui/common.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { inboxRowSelector, writeBrowserIssue } from './flow-browser-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

async function savedIssue(service, name, { count, blocked } = {}) {
  const id = '20261218-flow-' + name;
  const issue = { id, title: 'Switch to ' + name, body: 'Inspect ' + name };
  await writeBrowserIssue(service, issue);
  const flow = service.flows.read(service.flows.selected(id));
  if (count) flow.blocks = flow.blocks.slice(0, count);
  else {
    const request = flow.blocks.find((b) => b.kind === 'request');
    const work = flow.blocks.find((b) => b.kind === 'work');
    request.data.fields = { type: 'feature' };
    work.after = [request.id];
    if (blocked) Object.assign(work, { prompt: 'Fixture custom prompt', skill: null, skillExplicit: true });
    if (blocked) work.attempts.push({ id: 'blocked-work', status: 'blocked', summary: 'Check failed.' });
    flow.blocks = [request, work];
  }
  const saved = await service.flows.store.save(flow, flow.revision);
  return {
    ...issue,
    revision: saved.revision,
    label: flow.blocks[1].label,
    blocks: flow.blocks.map((block) => block.id),
  };
}

function selection(url, issue) {
  return (
    url.pathname === '/api/flow' &&
    url.searchParams.get('issue') === issue.id &&
    url.searchParams.get('view') === 'selected'
  );
}

async function openFlow(page, issue) {
  const response = page.waitForResponse((r) => selection(new URL(r.url()), issue));
  await page.locator(inboxRowSelector(issue)).click();
  const result = await response;
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).issue.id, issue.id);
  await page.locator('#graph:not([inert])[data-issue="' + issue.id + '"] [data-block="request"]').waitFor();
}

async function sample(page, issue, edit = false) {
  let released = false;
  await page.route(
    (url) => selection(url, issue),
    async (route) => {
      const [response] = await Promise.all([route.fetch(), delay(900)]);
      released = true;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  const row = page.locator(inboxRowSelector(issue));
  await page.evaluate(() => {
    window.switchStart = window.blockStart = undefined;
    document.addEventListener(
      'click',
      () => {
        window.switchStart = performance.now();
        document.querySelector('#graph').addEventListener(
          'click',
          () => {
            window.blockStart = performance.now();
          },
          { capture: true, once: true }
        );
      },
      { capture: true, once: true }
    );
  });
  const response = page.waitForResponse((r) => selection(new URL(r.url()), issue));
  await row.click();
  const card = page.locator('#graph [data-block="' + issue.blocks[1] + '"]');
  await card.click();
  const timing = await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const end = performance.now();
    return { switchMs: Math.round(end - window.switchStart), blockMs: Math.round(end - window.blockStart) };
  });
  assert.ok(timing.switchMs >= timing.blockMs && timing.blockMs >= 0);
  assert.equal(await page.locator('#rename-issue').innerText(), issue.title);
  assert.equal(await card.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#inspector-block-name').innerText(), issue.label);
  assert.deepEqual(
    await page.locator('#graph [data-block]').evaluateAll((nodes) => nodes.map((n) => n.dataset.block)),
    issue.blocks
  );
  assert.ok((await page.locator('#inspector-body').innerText()).trim());
  const label = page.locator('#block-form input[name="label"]');
  assert.equal(await label.inputValue(), issue.label);
  assert.ok(await label.isEditable());
  assert.ok(await page.locator('#run-block:enabled').isVisible());
  if (edit) await label.fill('Draft label');
  assert.equal(released, false, 'A block must open before the selected Flow response');
  const result = await response;
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).issue.id, issue.id);
  await page.locator('#graph[data-issue="' + issue.id + '"]').waitFor();
  assert.equal(await label.inputValue(), edit ? 'Draft label' : issue.label);
  if (edit) {
    assert.ok(await label.evaluate((field) => document.activeElement === field), 'Refresh must preserve typing focus');
    await page.keyboard.type(' continued');
    assert.equal(await label.inputValue(), 'Draft label continued');
    await label.fill(issue.label);
  }
  assert.equal(await card.getAttribute('aria-pressed'), 'true');
  return timing;
}

async function holdSelection(page, issue) {
  const pending = Promise.withResolvers();
  const held = Promise.withResolvers();
  await page.route(
    (url) => selection(url, issue),
    async (route) => {
      const response = await route.fetch();
      held.resolve();
      await pending.promise;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  await page.locator(inboxRowSelector(issue)).click();
  await held.promise;
  return async () => {
    pending.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  };
}

async function firstVisitAction(page, issue, action) {
  const release = await holdSelection(page, issue);
  try {
    await page.locator('#graph [data-block="' + issue.blocks[1] + '"]').click();
    if (action === 'update') {
      assert.equal(await page.locator('#run-block:enabled[data-action="continue"]').innerText(), 'Retry');
      await page.locator('#block-form input[name="label"]').fill('Edited before refresh');
      const prompt = await openPrompt(page);
      assert.equal(await prompt.inputValue(), 'Fixture custom prompt');
      await prompt.fill('New custom prompt');
    } else if (issue.issueIds) {
      await excludeChild(page, issue);
    }
    const button = page.locator(action === 'update' ? '#block-form [type=submit]' : '#run-block');
    await button.evaluate((element) => {
      element.addEventListener(
        'click',
        () => {
          window.actionStart = performance.now();
        },
        { capture: true, once: true }
      );
    });
    const result = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/flow-action');
    await button.click();
    const response = await result;
    const body = response.request().postDataJSON();
    assert.equal(body.action, action);
    assert.equal(body.issueId, issue.id);
    assert.equal(body.revision, issue.revision);
    assert.equal(body.blockId, issue.blocks[1]);
    if (action === 'update')
      assert.deepEqual(body.changes, { label: 'Edited before refresh', prompt: 'New custom prompt' });
    if (issue.issueIds) assert.deepEqual(body.workIssueIds, [issue.issueIds[0]]);
    const data = await response.json();
    assert.equal(response.status(), 200, data.error);
    assert.ok(!data.error, data.error);
    return await page.evaluate(() => {
      const post = performance
        .getEntriesByType('resource')
        .find((r) => r.startTime >= window.actionStart && new URL(r.name).pathname === '/api/flow-action');
      return {
        dispatchMs: Math.round(post.startTime - window.actionStart),
        responseMs: Math.round(post.responseEnd - window.actionStart),
      };
    });
  } finally {
    await release();
  }
}

async function changeRevision(service, page, issue) {
  const flow = service.flows.read(service.flows.selected(issue.id));
  flow.blocks[1].label = 'Revised block';
  await service.flows.store.save(flow, flow.revision);
  const sidebar = page.waitForResponse((r) => new URL(r.url()).searchParams.get('view') === 'sidebar');
  service.flowChanges.notify('inbox');
  const result = await (await sidebar).json();
  const row = result.issues.find((x) => x.id === issue.id);
  assert.equal(row.flowPreview.blocks[1].label, flow.blocks[1].label);
  return { ...issue, label: flow.blocks[1].label };
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'flow-switch-'));
  git(root, 'init', '-q', '-b', 'dev');
  git(
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=flow@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Base'
  );
  const service = new FactoryUI(root);
  const executions = [];
  service.flows = createIssueFlows(service, {
    executor: {
      async run({ block, attempt }) {
        executions.push({ block: block.id, children: attempt.workIssueIds });
        return { summary: 'Fixture completed.', artifacts: {} };
      },
      close() {},
    },
  });
  const server = createFactoryServer(service, { projectAccountOrigin: '' });
  let browser;
  t.after(async () => {
    await browser?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch({ channel: 'chrome' });
  return { service, browser, server, executions };
}

async function issuePage({ browser, server }, a) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + a.id);
  await page.locator('#request-form').waitFor();
  return { page, errors };
}

test('Switching saved Flows opens a block inspector before live details arrive', { timeout: 40000 }, async (t) => {
  const app = await fixture(t);
  const { service, executions } = app;
  const a = await savedIssue(service, 'alpha', { count: 2 });
  const b = await savedIssue(service, 'beta', { count: 3 });
  const edit = await savedIssue(service, 'edit', { blocked: true });
  const run = await savedIssue(service, 'run');
  const { page, errors } = await issuePage(app, a);
  const samples = [await sample(page, b, true)];
  for (const issue of [a, b, a, b, a, b]) samples.push(await sample(page, issue));
  t.diagnostic(JSON.stringify({ chrome: app.browser.version(), samples }));
  await sample(page, await changeRevision(service, page, a));
  await openFlow(page, b);
  const release = await holdSelection(page, a);
  await openFlow(page, b);
  await release();
  assert.equal(await page.locator('#rename-issue').innerText(), b.title);
  const otherBlock = page.locator('#graph [data-block="' + b.blocks[1] + '"]');
  await otherBlock.click();
  assert.equal(await otherBlock.getAttribute('aria-pressed'), 'true');
  const saveTiming = await firstVisitAction(page, edit, 'update');
  assert.equal(service.flows.read(service.flows.selected(edit.id)).blocks[1].label, 'Edited before refresh');
  assert.equal(service.flows.read(service.flows.selected(edit.id)).blocks[1].prompt, 'New custom prompt');
  const runTiming = await firstVisitAction(page, run, 'start');
  t.diagnostic(JSON.stringify({ saveTiming, runTiming }));
  await service.flows.active.get(run.id)?.task;
  assert.deepEqual(
    executions.map((x) => x.block),
    [run.blocks[1]]
  );
  assert.deepEqual(errors, []);
});

async function openPrompt(page, skill) {
  await page.locator('#block-form details.system-prompt summary').click();
  const mode = page.locator('#block-form select[name=prompt-mode]');
  if (skill) {
    assert.equal(await mode.inputValue(), 'skill');
    assert.equal(await page.locator('#block-form select[name=skill]').inputValue(), skill);
    await mode.selectOption('text');
  }
  return page.locator('#block-form textarea[name=prompt]');
}

async function masterIssue(flows) {
  const folder = 'Work scope';
  await flows.action({ action: 'create-folder', name: folder });
  const issueIds = [];
  for (const description of ['Update documentation', 'Check browser rendering']) {
    const { issue } = await flows.action({
      action: 'capture',
      description,
      folder,
      storageProfile: 'files',
      requestId: randomUUID(),
    });
    issueIds.push(issue.id);
  }
  const preview = await flows.action({ action: 'folder-group-preview', folder, issueIds });
  const { issue, flow } = await flows.action({
    action: 'folder-group-create',
    previewId: preview.id,
    wording: preview.wording,
    requestId: randomUUID(),
  });
  const work = flow.blocks.find((block) => block.kind === 'work');
  return {
    id: issue.id,
    revision: flow.revision,
    issueIds,
    blocks: ['request', work.id],
    skill: work.skill,
    prompt: work.prompt,
  };
}

async function excludeChild(page, issue) {
  const children = page.locator('#inspector-body [data-work-child]');
  assert.equal(await children.count(), 2);
  const excluded = page.locator('[data-work-child="' + issue.issueIds[1] + '"]');
  await excluded.uncheck();
  assert.equal(await excluded.isChecked(), false);
  return excluded;
}

test(
  'A first visit keeps the prompt and selected sub-issues across refresh and starts only checked Work',
  { timeout: 30000 },
  async (t) => {
    const app = await fixture(t);
    const a = await savedIssue(app.service, 'home');
    const master = await masterIssue(app.service.flows);
    const { page, errors } = await issuePage(app, a);
    const release = await holdSelection(page, master);
    await page.locator('#graph [data-block="' + master.blocks[1] + '"]').click();
    const excluded = await excludeChild(page, master);
    const remaining = page.locator('[data-work-child="' + master.issueIds[0] + '"]');
    await remaining.uncheck();
    await page.locator('#run-block').click();
    await page.getByText('Select at least one sub-issue to work on.', { exact: true }).waitFor();
    assert.deepEqual(app.executions, []);
    await remaining.check();
    assert.ok(master.skill);
    const field = await openPrompt(page, master.skill);
    assert.equal(await field.inputValue(), master.prompt || '');
    await field.fill('Prompt draft');
    await release();
    await page.locator('#graph[data-issue="' + master.id + '"]').waitFor();
    assert.equal(await excluded.isChecked(), false);
    assert.ok(await field.evaluate((input) => document.activeElement === input));
    await page.keyboard.type(' continued');
    assert.equal(await field.inputValue(), 'Prompt draft continued');
    assert.deepEqual(errors, []);
    await page.close();
    const fresh = await issuePage(app, a);
    await firstVisitAction(fresh.page, master, 'start');
    await app.service.flows.active.get(master.id)?.task;
    assert.deepEqual(app.executions, [{ block: master.blocks[1], children: [master.issueIds[0]] }]);
    assert.deepEqual(fresh.errors, []);
  }
);
