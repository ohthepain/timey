import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
import { buildDesignPreview } from './design-preview.mjs';

test('component uses disposable state and simulated services across immutable versions', async (t) => {
  const projectRoot = process.cwd();
  const parent = path.join(projectRoot, '.issues/evidence');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'preview-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const original = await readFile('src/components/TempoInput.tsx');
  const records = [{ id: 'original', label: 'Disposable record' }];
  const actions = [
    { kind: 'write', label: 'Add record', target: 'New record' },
    { kind: 'delete', label: 'Delete original', target: 'original' },
    { kind: 'email', label: 'Send email' },
    { kind: 'payment', label: 'Pay invoice' },
    { kind: 'navigate', label: 'Continue', target: 'Receipt' },
  ];
  const options = {
    projectRoot,
    workspaceDir: path.join(root, 'first'),
    revision,
    records,
    capture: { elements: [{ component: 'TempoInput' }], bpm: 95 },
    design: { actions },
  };
  const first = await buildDesignPreview(options);
  assert.equal(first.fidelity, 'Captured component state');
  const requests = [];
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route(/^https?:/, (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.route('https://preview.example.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<iframe style="width:95vw;height:92vh;border:0" sandbox="allow-scripts"></iframe>',
    })
  );
  await page.goto('https://preview.example.test/');
  await page.evaluate((html) => {
    window.addEventListener('message', (event) => {
      if (event.data.type === 'design-preview-error') document.title = event.data.diagnostic;
    });
    document.querySelector('iframe').srcdoc = html;
  }, first.html);
  const frame = page.frameLocator('iframe');
  assert.equal(await frame.locator('input').inputValue(), '95');
  await frame.getByLabel('Increase tempo').click();
  assert.equal(await frame.locator('input').inputValue(), '96');
  for (const action of actions) {
    await frame.getByRole('button', { name: action.label, exact: true }).click();
    assert.match(await frame.locator('output').textContent(), /simulated/);
  }
  assert.equal(await frame.locator('h1').textContent(), 'Receipt');
  assert.equal(await frame.locator('ul').textContent(), 'New record');
  await page.screenshot({ path: path.join(parent, 'isolated-prototype-workflow.png') });
  await frame.locator('body').evaluate(() =>
    setTimeout(() => {
      throw Error('Forced preview runtime failure');
    }, 0)
  );
  await page.waitForFunction(() => document.title.includes('Forced preview runtime failure'));
  assert.deepEqual(records, [{ id: 'original', label: 'Disposable record' }]);
  assert.deepEqual(await frame.locator('#effects li').allTextContents(), [
    'Simulated email: Send email',
    'Simulated payment: Pay invoice',
  ]);
  assert.deepEqual(requests, []);
  assert.deepEqual(await readFile('src/components/TempoInput.tsx'), original);
  const fallback = await buildDesignPreview({
    ...options,
    revision: 'unavailable',
    workspaceDir: path.join(root, 'second'),
  });
  assert.equal(fallback.fidelity, 'Interactive approximation');
  assert.ok(fallback.diagnostics.length);
  const mock = await buildDesignPreview({
    ...options,
    design: { mode: 'mockup' },
    workspaceDir: path.join(root, 'third'),
  });
  assert.equal(mock.fidelity, 'Visual mockup');
  assert.doesNotMatch(mock.html, /<script>/);
  assert.equal(await readFile(path.join(options.workspaceDir, 'index.html'), 'utf8'), first.html);
  await assert.rejects(buildDesignPreview(options), { code: 'EEXIST' });
});
