import assert from 'node:assert/strict';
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

async function savedIssue(service, name, count) {
  const id = '20261218-flow-' + name;
  const issue = { id, title: 'Switch to ' + name, body: 'Inspect ' + name };
  await writeBrowserIssue(service, issue);
  const flow = service.flows.read(service.flows.selected(id));
  flow.blocks = flow.blocks.slice(0, count);
  await service.flows.store.save(flow, flow.revision);
  return { ...issue, label: flow.blocks[1].label, blocks: flow.blocks.map((block) => block.id) };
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

async function sample(page, issue, warm) {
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
  if (warm) {
    assert.equal(await label.inputValue(), issue.label);
    assert.ok(await label.isEditable());
  } else {
    assert.ok((await page.locator('#inspector-body .detail-copy').innerText()).trim());
    assert.equal(await page.locator('#run-block:enabled').isVisible(), false);
  }
  assert.equal(released, false, 'A block must open before the selected Flow response');
  const result = await response;
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).issue.id, issue.id);
  await page.locator('#graph[data-issue="' + issue.id + '"]').waitFor();
  assert.equal(await label.inputValue(), issue.label);
  assert.equal(await card.getAttribute('aria-pressed'), 'true');
  return timing;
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

test('Switching saved Flows opens a block inspector before live details arrive', { timeout: 40000 }, async (t) => {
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
  service.flows = createIssueFlows(service);
  const server = createFactoryServer(service, { projectAccountOrigin: '' });
  let browser;
  t.after(async () => {
    await browser?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const a = await savedIssue(service, 'alpha', 2);
  const b = await savedIssue(service, 'beta', 3);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + a.id);
  await page.locator('#request-form').waitFor();
  const samples = [await sample(page, b, false)];
  for (const issue of [a, b, a, b, a, b]) samples.push(await sample(page, issue, true));
  t.diagnostic(JSON.stringify({ chrome: browser.version(), samples }));
  await sample(page, await changeRevision(service, page, a), false);
  await openFlow(page, b);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  await page.route(
    (url) => selection(url, a),
    async (route) => {
      const response = await route.fetch();
      started.resolve();
      await pending.promise;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  await page.locator(inboxRowSelector(a)).click();
  await started.promise;
  await openFlow(page, b);
  pending.resolve();
  await page.unrouteAll({ behavior: 'wait' });
  assert.equal(await page.locator('#rename-issue').innerText(), b.title);
  const otherBlock = page.locator('#graph [data-block="' + b.blocks[1] + '"]');
  await otherBlock.click();
  assert.equal(await otherBlock.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(errors, []);
});
