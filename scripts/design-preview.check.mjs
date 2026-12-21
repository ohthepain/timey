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

test('visible captured transport buttons preserve and simulate playback and recording', async (t) => {
  const projectRoot = process.cwd();
  const parent = path.join(projectRoot, '.issues/evidence');
  await mkdir(parent, { recursive: true });
  const workspace = await mkdtemp(path.join(parent, 'captured-transport-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const builder = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await builder.build({
    entryPoints: ['src/components/screenCapture.ts'],
    globalName: 'screenFixture',
    bundle: true,
    write: false,
    format: 'iife',
    define: { 'import.meta.env.VITE_FACTORY_REVISION': JSON.stringify(revision) },
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://transport.example.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div class="transport-controls"><button>Stop</button><button>Record</button><input style="margin-left:1rem" value="private"></div>',
    })
  );
  await page.goto('https://transport.example.test/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const capture = await page.evaluate(() => window.screenFixture.captureScreen());
  assert.deepEqual(
    capture.elements.filter((el) => el.role === 'button').map((el) => el.label),
    ['Stop', 'Record']
  );
  assert.equal(JSON.stringify(capture).includes('private"'), false);
  const result = await buildDesignPreview({
    projectRoot,
    workspaceDir: path.join(workspace, 'version'),
    revision,
    capture,
  });
  assert.equal(result.fidelity, 'Captured component state');
  assert.deepEqual(result.simulated, ['playback', 'recording']);
  await page.evaluate((html) => {
    const frame = document.createElement('iframe');
    frame.sandbox = 'allow-scripts';
    frame.srcdoc = html;
    document.body.append(frame);
    window.addEventListener('message', (e) => {
      if (e.data.type === 'design-preview-state') window.savedPreview = e.data;
    });
  }, result.html);
  const frame = page.frameLocator('iframe');
  const button = (name) => frame.getByRole('button', { name, exact: true });
  await button('Stop').click();
  await button('Record').click();
  await page.waitForFunction(() => window.savedPreview?.transport === 'recording');
  assert.equal(await page.getByRole('button', { name: 'Record', exact: true }).count(), 1);
  await button('Play').waitFor();
  await page.evaluate((html) => {
    document.querySelector('iframe').srcdoc = html;
  }, result.html);
  await button('Record').waitFor();
  await page.evaluate(() => {
    document
      .querySelector('iframe')
      .contentWindow.postMessage({ type: 'design-preview-restore', state: window.savedPreview }, '*');
  });
  await button('Play').waitFor();
  await button('Stop').click();
  await button('Play').click();
  await button('Record').waitFor();
  await page.waitForFunction(() => window.savedPreview?.transport === 'playing');
});
